import { requirePlayer } from '../../../server/utils/permissions/gate.js';
import { setNickname } from '../../../server/utils/games/games.js';
import { send } from '../../../server/utils/http.js';

/*
  Set what the signed-in person or the guest is called in every game. An empty nickname clears it. Not unique.
*/
export default async (request, response) => {
  const [error, session] = await requirePlayer(request);
  if(error) return send(response, [error, null]);
  send(response, await setNickname({ userId: session.user.id, guestSessionId: session.guestSessionId, nickname: request.body?.nickname }));
};
