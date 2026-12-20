'use strict';

// Makes a stored block reason safe for a child to read on the blocked screen.
// Cached reasons were written before the prompt asked for neutral wording and
// can quote swear words or describe things graphically. Anything that looks
// like profanity, slurs, sexual terms or graphic detail turns the whole reason
// into neutral categories ("use of expletives", "violence", ...). Quoted text
// or anything else we can't vouch for falls back to a generic line. The parent
// sees the raw reason after the passcode.

const CATEGORIES = [
  {
    label: 'hurtful language',
    re: /\b(n[i1!]gg\w*|f[a@]gg?\w*|retard\w*|trann(y|ies)|spics?|chinks?|kikes?|dykes?)\b/i,
  },
  {
    label: 'use of expletives',
    re: new RegExp([
      String.raw`\bf+u+c+k\w*`, String.raw`\bmotherf\w*`, String.raw`\bsh[i1!]t\w*`, String.raw`\bbullsh\w*`,
      String.raw`\bb[i1!]tch\w*`, String.raw`\bass(holes?|es)?\b`, String.raw`\bbastards?\b`, String.raw`\bdicks?\b`,
      String.raw`\bpiss\w*`, String.raw`\bcunts?\b`, String.raw`\bcocks?\b`, String.raw`\bpricks?\b`, String.raw`\btwats?\b`,
      String.raw`\bwank\w*`, String.raw`\bbollocks\b`, String.raw`\b(god)?damn\w*`, String.raw`\bcrap\w*`,
      String.raw`\bwtf\b`, String.raw`\bstfu\b`, String.raw`\bomfg\b`, String.raw`\bslut\w*`, String.raw`\bwhores?\b`,
      // masked swearing: f*ck, sh!t, a$$, b@#ch
      String.raw`\b[a-z]+[*#@$%]+[a-z*#@$%]*`, String.raw`[*#@$%]{2,}`,
    ].join('|'), 'i'),
  },
  {
    label: 'mature themes',
    re: /\b(sex\w*|porn\w*|nud(e|ity)|naked|boobs?|breasts?|penis\w*|vagina\w*|genital\w*|orgasm\w*|erotic\w*|fetish\w*|horny|masturbat\w*|rap(e|ed|ist|ing)|molest\w*|strip(per|tease)\w*|suicid\w*|self[- ]?harm\w*|cocaine|heroin|meth)\b/i,
  },
  {
    label: 'violence',
    re: /\b(gore|gory|blood\w*|decapitat\w*|behead\w*|dismember\w*|mutilat\w*|guts|corpses?|murder\w*|tortur\w*|stab(s|bed|bing|bings)?|kill\w*|shoot\w*|gun\w*)\b/i,
  },
];

const QUOTED = /["“”«»]|(^|\s)'[^']{1,80}'(?=[\s.,;:!?)]|$)/;
const MAX_LEN = 120;

function fallback(kidName) {
  return kidName ? `Not a good fit for ${kidName} right now.` : 'Not a good fit right now.';
}

function joinLabels(labels) {
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * @param {string|null} reason   raw stored reason
 * @param {string} [kidName]
 * @returns {string} reason safe to show a child
 */
function kidSafeReason(reason, kidName) {
  if (!reason || typeof reason !== 'string') return fallback(kidName);
  const text = reason.replace(/^LLM:\s*/i, '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback(kidName);
  // Only plain printable text; anything else we can't vouch for.
  if (/[^\x20-\x7E‘’“”–—…]/.test(text)) return fallback(kidName);

  const hits = CATEGORIES.filter(c => c.re.test(text)).map(c => c.label);
  if (hits.length) return `Blocked for ${joinLabels(hits)}.`;

  // Quoted words could be anything (slang, a swear we don't list): don't show them.
  if (QUOTED.test(text)) return fallback(kidName);

  if (text.length <= MAX_LEN) return text;
  const cut = text.slice(0, MAX_LEN);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : MAX_LEN).replace(/[\s,;:.-]+$/, '')}…`;
}

module.exports = { kidSafeReason };
