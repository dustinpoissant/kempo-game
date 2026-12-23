import { requireSession, hasPermission } from '../../../server/utils/permissions/gate.js';
import { findNicknames } from '../../../server/utils/games/store.js';
import { send } from '../../../server/utils/http.js';

/*
  Who the page is playing as: { id, name, guest, canPlay, nickname }. `nickname` is what they chose, or null. Never a token or an email.
*/
export default async (request, response) => {
  const [error, session] = await requireSession(request);
  if(error) return send(response, [error, null]);

  const nicknames = await findNicknames([session.user.id]);
  send(response, [null, {
    id: session.user.id,
    name: session.user.name,
    guest: session.user.guest,
    canPlay: await hasPermission(session, 'game:play'),
    nickname: nicknames.get(session.user.id) || null,
  }]);
};
