import { getPeople } from 'kempo-profiles/sdk';

/*
  Who the people in a game are, as everyone else sees them. This is the one place kempo-game asks kempo-profiles, so a name is
  never read from anywhere else: not the account, not a table of our own.

  `displayName` is the profile's display name, then the account's name, then (for a guest) "Guest" and four characters of
  their id, which is decided there, in one place for every extension.

  A roster is one list sent to every player in a game, so these cards are asked for without a `viewer`: nobody is hidden from
  anybody in it. Whether two people may be put in a game together is the invitation's business, not the roster's.
*/

/* The card of each person, by id. A person kempo-profiles cannot answer for is left out. */
export const findCards = async (ids) => {
  const cards = new Map();
  const unique = [...new Set(ids.filter(id => typeof id === 'string' && id))];
  if(!unique.length) return cards;

  const [error, found] = await getPeople(unique);
  if(error){
    console.error(`[kempo-game] could not look up the people in a game: ${error.msg || error}`);
    return cards;
  }
  for(const card of found) cards.set(card.id, card);
  return cards;
};

/* What each of these players is called, by id: `rows` are the game's player rows. */
export const findNames = async (rows) => {
  const names = new Map();
  for(const [id, card] of await findCards(rows.map(row => row.userId))){
    if(card.displayName) names.set(id, card.displayName);
  }
  return names;
};
