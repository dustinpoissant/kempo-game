import getManager from '../server/utils/live/getManager.js';

/*
  The merge has committed. A game that is running holds its players in memory, with the guest as a player under their public
  guest id, so each is told to read the table again: the guest's place is now the user's, and the guest's connections are
  closed. The browser reconnects (it has a login cookie now and no guest cookie) and is let in as the user.

  `results` is what each guest:merged handler returned. Only the ones that came from this extension are ours.
*/
export default async ({ results = [] }) => {
  const manager = getManager();
  for(const entry of results){
    if(entry?.owner !== 'kempo-game' || !Array.isArray(entry.result?.gameIds)) continue;
    for(const gameId of entry.result.gameIds) await manager.refresh(gameId);
  }
};
