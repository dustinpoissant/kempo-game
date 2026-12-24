import { randomInt } from 'crypto';

/*
  Game codes: what one player reads out or pastes to another to let them straight into a game.

  Four to ten characters from an alphabet with nothing that can be mistaken for something else (no 0/O, 1/I/L). A code
  starts at four characters, which is easy to type and about 920,000 codes; when a new game keeps hitting codes that are
  taken (`TRIES_PER_LENGTH` times in a row) the next game's code is one character longer, and so on up to ten (about 820 trillion).
  Codes of different lengths live side by side: a code is looked up exactly as typed, so "K7MQ" and "K7MQ4" are different
  codes. A code is not a password: it lets someone into a game that has room, and a game type's own `onInput` and the
  `game:before_join` guard are still what decide what they may do there.
*/
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MIN_CODE_LENGTH = 4;
export const MAX_CODE_LENGTH = 10;
export const TRIES_PER_LENGTH = 20;
/* Every try there is: TRIES_PER_LENGTH at each length from the shortest to the longest */
export const MAX_CODE_ATTEMPTS = TRIES_PER_LENGTH * (MAX_CODE_LENGTH - MIN_CODE_LENGTH + 1);

/* How long the code of the `attempt`th try (0-based) is: the shortest until it has failed TRIES_PER_LENGTH times, then one longer */
export const codeLengthForAttempt = attempt => Math.min(MAX_CODE_LENGTH, MIN_CODE_LENGTH + Math.floor(attempt / TRIES_PER_LENGTH));

export const newCode = (length = MIN_CODE_LENGTH) => Array.from({ length }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

/*
  What someone typed, as a code, or null when it cannot be one. Case, spaces and dashes are ignored, so
  "k7m-q4d" and "K7MQ4D" are the same code.
*/
export const normaliseCode = (value) => {
  if(typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[\s-]/g, '');
  return code.length >= MIN_CODE_LENGTH && code.length <= MAX_CODE_LENGTH && [...code].every(char => CODE_ALPHABET.includes(char)) ? code : null;
};
