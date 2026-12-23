import { randomInt } from 'crypto';

/*
  Game codes: what one player reads out or pastes to another to let them straight into a game.

  Six characters from an alphabet with nothing that can be mistaken for something else (no 0/O, 1/I/L), which is
  about a billion codes, so a code is easy to say aloud and a guess is not worth making. A code is not a
  password: it lets someone into a game that has room, and a game type's own `onInput` and the
  `game:before_join` guard are still what decide what they may do there.
*/
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;

export const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

/*
  What someone typed, as a code, or null when it cannot be one. Case, spaces and dashes are ignored, so
  "k7m-q4d" and "K7MQ4D" are the same code.
*/
export const normaliseCode = (value) => {
  if(typeof value !== 'string') return null;
  const code = value.toUpperCase().replace(/[\s-]/g, '');
  return code.length === CODE_LENGTH && [...code].every(char => CODE_ALPHABET.includes(char)) ? code : null;
};
