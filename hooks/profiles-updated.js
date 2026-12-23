import getManager from '../server/utils/live/getManager.js';
import { findPlacesOf } from '../server/utils/games/store.js';

/*
  kempo-profiles says a person's profile changed. A running game holds each player's name in memory, in its roster, so the games
  they are in read their players again and show the new display name at once.

  `changed` lists what changed, and only a display name is shown in a game. If the list is missing the games refresh anyway,
  which is harmless. A game that is not running has nothing to refresh, since its names are read when it starts.

  One game failing to refresh does not stop the others.
*/
export default async ({ personId, changed } = {}) => {
  if(typeof personId !== 'string' || !personId) return;
  if(Array.isArray(changed) && !changed.includes('displayName')) return;

  const manager = getManager();
  const gameIds = new Set((await findPlacesOf(personId)).map(place => place.gameId));
  for(const gameId of gameIds){
    try {
      await manager.refresh(gameId);
    } catch(error) {
      console.error(`[kempo-game] could not refresh game ${gameId} after ${personId} changed: ${error?.message || error}`);
    }
  }
};
