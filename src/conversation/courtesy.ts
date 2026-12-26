/**
 * Messages that are manners rather than answers.
 *
 * "Thank you", "ok sir", "🙏" and "wait 5 minutes" are what people type between
 * answers. None of them needs a reply, and each used to get one: the open
 * question again, under "Sorry, I could not use that as an answer".
 *
 * Everything here is a comparison against word lists, and only on the whole
 * message. One word that is not on a list and the message goes to the
 * interpreter like any other, so an answer that starts politely is still read
 * as an answer.
 */

/**
 * Lower case, no punctuation or emoji, single spaces. For comparing a reply
 * with an option's label: the vowel signs of the Indian scripts are dropped
 * from both sides, so small spelling slips still match.
 */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The same, with the vowel signs kept. The words below are short enough that
 * dropping them turns one into another: Telugu "sare" (ok) and "sar" (sir).
 */
function spoken(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200B-\u200D\u20E3\uFE0E\uFE0F]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type Manner =
  | 'greeting'
  /** "Hai": hello in Chennai, "there is" in Hindi. Which one depends on the question. */
  | 'hai'
  /** "Sir", "madam" on its own: somebody trying to get our attention. */
  | 'address'
  /** "Please", "dear", "all": says nothing alone, changes nothing beside another word. */
  | 'filler'
  | 'yes'
  | 'ok'
  /** 👍, "mm": agreement, but not clear enough to record a consent with. */
  | 'nod'
  | 'no'
  /** Thanks, sorry, a smiley. */
  | 'thanks'
  | 'bye'
  /** "Wait", "one minute", "sending now". */
  | 'wait'
  /** "?", "what", "I don't understand": they want the question again. */
  | 'lost';

/** `#` stands for any number, so "wait 5 minutes" and "wait 10 minutes" are one entry. */
const PHRASES: Record<Exclude<Manner, 'hai'>, string[]> = {
  greeting: [
    'hi', 'hello', 'helo', 'hallo', 'hlo', 'hllo', 'hlw', 'hlow', 'hellow', 'hey', 'heya', 'hie', 'hy',
    'good morning', 'good afternoon', 'good evening', 'gud morning', 'gud evening', 'gud afternoon',
    'gud mrng', 'good mrng', 'good mng', 'gud mng', 'very good morning',
    'how are you', 'how are u', 'how r u', 'how r you',
    'vanakkam', 'vanakam', 'namaste', 'namasthe', 'namaskar', 'namaskaram', 'namaskara',
    'assalamu alaikum', 'assalamualaikum',
    'வணக்கம்', 'ஹாய்', 'ஹலோ', 'ஹெலோ', 'காலை வணக்கம்', 'மாலை வணக்கம்',
    'नमस्ते', 'नमस्कार', 'हाय', 'हेलो', 'हैलो', 'हेल्लो',
    'నమస్కారం', 'నమస్తే', 'హాయ్', 'హలో', 'హెలో',
    'നമസ്കാരം', 'നമസ്തേ', 'ഹായ്', 'ഹലോ', 'ഹെലോ',
  ],
  address: [
    'sir', 'sirr', 'madam', 'mam', 'maam', 'ma am', 'bro', 'brother', 'anna', 'akka', 'bhai',
    'bhaiya', 'boss', 'sister', 'ji',
    'சார்', 'மேடம்', 'அண்ணா', 'அக்கா', 'सर', 'मैडम', 'भाई', 'సార్', 'సర్', 'మేడం', 'అన్నా',
    'സാർ', 'സർ', 'മാഡം', 'ചേട്ടാ',
  ],
  filler: ['please', 'pls', 'plz', 'dear', 'team', 'friend', 'friends', 'all', 'there', 'respected'],
  yes: [
    'y', 'ya', 'yaa', 'yah', 'yes', 'yea', 'yeah', 'yep', 'yup', 'sure', 'correct', 'right', 'done',
    'i agree', 'agree', 'agreed', 'of course', 'all correct', 'all ok', 'all good', 'all is correct',
    'it is correct', 'its correct', 'it s correct', 'thats correct', 'that s correct',
    'that is correct', 'everything is correct', 'everything correct',
    'ஆம்', 'ஆமா', 'ஆமாம்', 'aam', 'aama', 'aamaa', 'aamam', 'amam',
    'हाँ', 'हां', 'जी', 'हाँ जी', 'जी हाँ', 'haan', 'haa', 'ha', 'han', 'haan ji', 'ji haan', 'ji ha',
    'అవును', 'avunu',
    'അതെ', 'athe', 'athey',
  ],
  ok: [
    'ok', 'okay', 'k', 'alright', 'all right', 'noted', 'understood', 'got it', 'i understand',
    'i understood',
    'சரி', 'ஓகே', 'சரிங்க', 'sari', 'seri', 'saringa',
    'ठीक', 'ठीक है', 'ओके', 'thik', 'theek', 'theek hai', 'thik hai', 'tik hai',
    'సరే', 'ఓకే', 'sare',
    'ശരി', 'ഓക്കേ', 'ഓകെ', 'shari',
  ],
  nod: [],
  no: [
    'n', 'no', 'nope', 'nah', 'no no',
    'illai', 'illa', 'இல்லை', 'இல்ல', 'வேண்டாம்', 'வேணாம்', 'vendam', 'venda', 'venam',
    'नहीं', 'नही', 'ना', 'nahi', 'nahin',
    'కాదు', 'లేదు', 'వద్దు', 'kaadu', 'ledu', 'vaddu',
    'അല്ല', 'ഇല്ല', 'വേണ്ട', 'alla',
  ],
  thanks: [
    'thanks', 'thank', 'thank you', 'thank u', 'thankyou', 'thanku', 'thnks', 'thnx', 'thx', 'tnx',
    'tks', 'tq', 'tqs', 'ty', 'thanks a lot', 'thank you so much', 'thank you very much',
    'thank u so much', 'thank u very much', 'thanks so much', 'many thanks',
    'welcome', 'you are welcome', 'most welcome', 'no problem', 'its ok', 'it s ok', 'it is ok',
    'sorry', 'so sorry', 'sry', 'god bless you', 'ha ha', 'ha ha ha', 'haha', 'hahaha',
    'நன்றி', 'மிக்க நன்றி', 'தேங்க்ஸ்', 'மன்னிக்கவும்', 'nandri', 'nanri', 'romba nandri',
    'धन्यवाद', 'शुक्रिया', 'थैंक्यू', 'थैंक्स', 'dhanyavad', 'dhanyawad', 'dhanyavaad', 'shukriya',
    'ధన్యవాదాలు', 'థాంక్స్', 'థాంక్యూ', 'క్షమించండి', 'dhanyavadalu',
    'നന്ദി', 'താങ്ക്സ്', 'താങ്ക്യൂ', 'nanni',
  ],
  bye: ['bye', 'bye bye', 'good night', 'gud night', 'see you', 'take care'],
  wait: [
    'wait', 'please wait', 'wait a minute', 'wait for some time', 'wait some time',
    'wait # minute', 'wait # minutes', 'wait # min', 'wait # mins', 'wait # hour', 'wait # hours',
    '# minute', '# minutes', '# min', '# mins', 'after # minutes', 'after # min', 'after # mins',
    'in # minutes', 'in # min', 'one minute', 'one min', 'one second', 'just a minute',
    'a minute', 'few minutes', 'a few minutes', 'two minutes', 'two min', 'five minutes', 'five min',
    'sending', 'sending now', 'i am sending', 'im sending', 'i m sending', 'i am sending now',
    'now sending', 'i will send', 'i ll send', 'ill send', 'will send', 'i will send now',
    'i will send it now', 'i will send you', 'let me send', 'i will upload', 'i will upload now',
    'iru', 'irunga', 'oru nimisham', 'oru nimidam', 'konjam wait pannunga', 'anuppuren', 'anupuren',
    'anupren', 'ippo anuppuren',
    'காத்திருங்கள்', 'ஒரு நிமிடம்', 'ஒரு நிமிஷம்', 'இருங்க', 'அனுப்புகிறேன்', 'அனுப்புறேன்',
    'रुको', 'रुकिए', 'एक मिनट', 'भेजता हूँ', 'भेज रहा हूँ', 'ruko', 'rukiye', 'ek minute', 'ek min',
    'bhej raha hu', 'bhej raha hoon', 'bhejta hu',
    'ఆగండి', 'ఒక నిమిషం', 'ఒక్క నిమిషం', 'పంపిస్తాను', 'agandi', 'pampistanu',
    'കാത്തിരിക്കൂ', 'ഒരു മിനിറ്റ്', 'അയക്കാം', 'ayakkam', 'oru minute',
  ],
  lost: [
    'what', 'how', 'what is this', 'what to do', 'what should i do', 'what to send', 'what to type',
    'i dont understand', 'i don t understand', 'dont understand', 'don t understand',
    'i do not understand', 'do not understand', 'not understand', 'not understood',
    'i did not understand', 'did not understand', 'i didnt understand', 'i didn t understand',
    'didnt understand', 'didn t understand', 'cant understand', 'can t understand',
    'i cant understand', 'i can t understand', 'cannot understand', 'i cannot understand',
    'i am not understand', 'i am not understanding', 'not understanding', 'no understand',
    'puriyala', 'puriyalai', 'puriyala enna', 'purila', 'puriyavillai', 'puriyavilla', 'enna',
    'புரியல', 'புரியலை', 'புரியவில்லை', 'என்ன',
    'samajh nahi aaya', 'samajh nahi aya', 'samajh nahin aaya', 'samajh nahi', 'kya',
    'समझ नहीं आया', 'समझ में नहीं आया', 'नहीं समझा', 'क्या',
    'అర్థం కాలేదు', 'అర్థం కావడం లేదు', 'ardam kaledu', 'artham kaledu', 'ardham kaledu', 'ఏమిటి',
    'മനസ്സിലായില്ല', 'മനസിലായില്ല', 'manasilayilla', 'manassilayilla', 'എന്താ',
  ],
};

const LEXICON = new Map<string, Manner>();
for (const [manner, phrases] of Object.entries(PHRASES) as Array<[Manner, string[]]>) {
  // `#` is not a letter, so it is put back after `spoken` has removed it.
  for (const phrase of phrases) {
    const key = phrase
      .split('#')
      .map((part) => spoken(part))
      .join(' # ')
      .trim();
    if (!LEXICON.has(key)) LEXICON.set(key, manner);
  }
}

const LONGEST = Math.max(...[...LEXICON.keys()].map((key) => key.split(' ').length));

/** The same words with their letters held down: "okkk", "yesss", "hellooo", "mmm". */
const STRETCHED: Array<[RegExp, Manner]> = [
  [/^(?:h+i+|h+e+l+l*o+|h+l+o+|h+e+y+)$/, 'greeting'],
  [/^h+a+i+$/, 'hai'],
  [/^o+k+(?:a+y+|e+y+|y+|i+e*)?$/, 'ok'],
  [/^k+$/, 'ok'],
  [/^y+e+s+$/, 'yes'],
  // "s" is how "yes" is very often typed in Tamil Nadu.
  [/^s{1,3}$/, 'yes'],
  [/^t+h+a+n+k+s+$/, 'thanks'],
  // Two letters or more. "HM" is left alone: it is hotel management on a CV.
  [/^(?:m{2,}|h+m{2,})$/, 'nod'],
];

const AGREEING = /[👍👌✅☑✔💯]/u;

/** Nothing longer is only manners, and this keeps a pasted advert out of the loop below. */
const MAX_LENGTH = 80;

/**
 * What a message consists of, when it consists of nothing but manners.
 *
 * Undefined as soon as one word is not on a list. "Ok thank you sir" is
 * `ok, thanks, address`; "ok I am a welder" is undefined.
 */
export function mannersOf(text: string): ReadonlySet<Manner> | undefined {
  const raw = text.trim();
  if (!raw || raw.length > MAX_LENGTH) return undefined;

  const words = spoken(raw)
    .split(' ')
    .filter(Boolean)
    .map((word) => (/^\d+$/.test(word) ? '#' : word));

  // Emoji or punctuation and nothing else.
  if (!words.length) {
    if (/[?？❓❔]/u.test(raw)) return new Set<Manner>(['lost']);
    return new Set<Manner>([AGREEING.test(raw) ? 'nod' : 'thanks']);
  }

  // "Ji" beside another word is politeness. By itself it is a yes.
  if (words.length === 1 && words[0] === 'ji') return new Set<Manner>(['yes']);

  const found = new Set<Manner>();
  for (let at = 0; at < words.length; ) {
    let length = Math.min(LONGEST, words.length - at);
    let manner: Manner | undefined;
    for (; length > 0; length--) {
      manner = LEXICON.get(words.slice(at, at + length).join(' '));
      if (manner) break;
    }
    if (!manner) {
      manner = STRETCHED.find(([pattern]) => pattern.test(words[at]!))?.[1];
      length = 1;
    }
    if (!manner) return undefined;
    found.add(manner);
    at += length;
  }

  // "All" and "there" answer real questions ("which country?" "all").
  if ([...found].every((manner) => manner === 'filler')) return undefined;
  return found;
}

const only = (found: ReadonlySet<Manner>, ...allowed: Manner[]): boolean =>
  [...found].every((manner) => allowed.includes(manner));

/** A yes in any of the five languages, politely or not. "Ok, wait" and "ok bye" are not one. */
export function saysYes(text: string): boolean {
  const found = mannersOf(text);
  return (
    !!found &&
    (found.has('yes') || found.has('ok')) &&
    only(found, 'yes', 'ok', 'nod', 'thanks', 'address', 'filler', 'greeting')
  );
}

export function saysNo(text: string): boolean {
  const found = mannersOf(text);
  return !!found?.has('no') && only(found, 'no', 'ok', 'thanks', 'address', 'filler');
}

/** Thanks, "ok sir", a smiley, "wait 5 minutes": there is nothing in it to reply to. */
export function isSmallTalk(text: string): boolean {
  const found = mannersOf(text);
  return (
    !!found &&
    !only(found, 'address', 'filler') &&
    only(found, 'ok', 'nod', 'thanks', 'bye', 'wait', 'address', 'filler')
  );
}

/** "Ok", "yes sir", 👍: agreeing to something, with nothing else said. */
export function onlyAgrees(text: string): boolean {
  const found = mannersOf(text);
  return (
    !!found &&
    !only(found, 'address', 'filler') &&
    only(found, 'yes', 'ok', 'nod', 'address', 'filler')
  );
}

/**
 * Words that are also somebody's name. At a question that asks for one they are
 * left for the interpreter: Anna, Sari and Han are candidates too.
 */
const ALSO_NAMES = new Set(
  ['anna', 'akka', 'sari', 'seri', 'shari', 'han', 'ha', 'haa', 'aama', 'amam', 'athe', 'alla', 'iru'].map(
    normalise,
  ),
);

export function mayBeAName(text: string): boolean {
  return ALSO_NAMES.has(normalise(text));
}

/** "Any update sir?", "what is my status": asking about an application, whatever is open. */
const STATUS_QUESTION =
  /\b(?:any (?:update|updates|news|reply|response)|(?:my|application|interview|job|visa) status|status of my|what happened|what about my (?:application|job|interview|visa))\b/;

export function asksForStatus(text: string): boolean {
  const asked = normalise(text);
  return asked.length <= 60 && (asked === 'status' || STATUS_QUESTION.test(asked));
}

/** "Nothing", "no change", "all ok": the way out of a menu that asks what to change. */
const NOTHING = new Set(
  [
    'nothing', 'nothing to change', 'nothing to update', 'no change', 'no changes', 'no need',
    'no need to change', 'no update', 'not needed', 'none', 'all ok', 'all correct', 'all good',
    'everything ok', 'everything is ok', 'everything is correct', 'correct', 'save', 'save it',
    'please save', 'please save it', 'cancel',
    'ஒன்றுமில்லை', 'மாற்றம் இல்லை', 'onnum illa', 'onnum illai',
    'कुछ नहीं', 'कोई बदलाव नहीं', 'kuch nahi', 'kuch nahin',
    'ఏమీ లేదు', 'ఏమీ వద్దు', 'emi ledu',
    'ഒന്നുമില്ല', 'മാറ്റമില്ല', 'onnumilla',
  ].map(normalise),
);

const POLITE_ENDING = /\s+(?:sir|madam|mam|maam|bro|brother|please|thanks|thank you)$/;
const POLITE_START = /^(?:ok|okay|no)\s+/;

export function saysNothingToChange(text: string): boolean {
  if (saysNo(text)) return true;
  let rest = normalise(text);
  for (let i = 0; i < 2 && !NOTHING.has(rest); i++) rest = rest.replace(POLITE_ENDING, '');
  return NOTHING.has(rest) || NOTHING.has(rest.replace(POLITE_START, ''));
}
