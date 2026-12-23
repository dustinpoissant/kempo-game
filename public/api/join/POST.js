import { requirePlayer } from '../../../server/utils/permissions/gate.js';
import { joinByCode } from '../../../server/utils/games/games.js';
import { send } from '../../../server/utils/http.js';

/*
  Join a game with the code its players share. No invitation is needed, only room in the game. With `observe: true` the person
  joins to watch instead: no seat is taken, so a full game can be watched, if its type allows observers and has room for one.
*/
export default async (request, response) => {
  const [error, session] = await requirePlayer(request);
  if(error) return send(response, [error, null]);
  send(response, await joinByCode({ code: request.body?.code, userId: session.user.id, guestSessionId: session.guestSessionId, observe: request.body?.observe === true }));
};
