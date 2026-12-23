import { getPeople } from 'kempo-profiles/sdk';
import { requireSession, hasPermission } from '../../../server/utils/permissions/gate.js';
import { send } from '../../../server/utils/http.js';

/*
  Who the page is playing as: { id, name, guest, canPlay, username, avatarUrl }. `name` is the display name kempo-profiles
  shows for them (a guest's included), `username` is null for a guest. Never a token or an email.

  If kempo-profiles cannot answer, the page still gets who it is, under the account's name and with no username or picture.
*/
export default async (request, response) => {
  const [error, session] = await requireSession(request);
  if(error) return send(response, [error, null]);

  const [peopleError, cards] = await getPeople([session.user.id], { viewer: session.user.id, restricted: session.restricted });
  const card = peopleError ? null : cards[0];

  send(response, [null, {
    id: session.user.id,
    name: card?.displayName || session.user.name,
    guest: session.user.guest,
    canPlay: await hasPermission(session, 'game:play'),
    username: card?.username || null,
    avatarUrl: card?.avatarUrl || null,
  }]);
};
