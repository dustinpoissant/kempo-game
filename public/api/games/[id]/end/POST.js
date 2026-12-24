import { requireSession, requirePermission, hasPermission } from '../../../../../server/utils/permissions/gate.js';
import { endGame } from '../../../../../server/utils/games/games.js';
import { send } from '../../../../../server/utils/http.js';

/*
  End a game: kept as history, closed to everyone. The owner may; so may an administrator.
*/
export default async (request, response) => {
  const [sessionError, session] = await requireSession(request);
  if(sessionError) return send(response, [sessionError, null]);

  const admin = await hasPermission(session, 'game:admin');
  if(!admin){
    const [permissionError] = await requirePermission(session, 'game:play');
    if(permissionError) return send(response, [permissionError, null]);
  }

  send(response, await endGame({ gameId: request.params?.id, actorId: admin ? undefined : session.user.id }));
};
