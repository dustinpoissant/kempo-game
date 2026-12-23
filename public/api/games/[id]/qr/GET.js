import { requireSession } from '../../../../../server/utils/permissions/gate.js';
import { getGame } from '../../../../../server/utils/games/games.js';
import { getType } from '../../../../../server/utils/types/types.js';
import { joinLink, originOf, qrSvg } from '../../../../../server/utils/games/qr.js';
import { send } from '../../../../../server/utils/http.js';

/*
  A QR code that opens the game's join page with its code, for a friend to scan. Only someone who has joined the game gets
  it: the code is what lets a stranger in, so it is not handed to anyone who asks. A guest may see it, as anyone in the game may.
  Someone watching has joined and so holds the code already: they may see it too (a TV showing the game in its lobby needs to).

  `?watch=1` draws the type's `watchUrl` instead, the page an observer opens. It is refused for a type that has none or does not
  allow observers, and, unlike the player's code, it is not refused when the game is full: observers need no seat.
*/
export default async (request, response) => {
  const [error, session] = await requireSession(request);
  if(error) return send(response, [error, null]);

  const [gameError, data] = await getGame({ gameId: request.params?.id });
  if(gameError) return send(response, [gameError, null]);

  const member = data.players.find(player => player.userId === session.user.id && player.status === 'joined');
  if(!member) return send(response, [{ code: 404, msg: 'Game not found' }, null]);

  const type = await getType(data.game.type);
  const watch = ['1', 'true'].includes(String(request.query?.watch));

  let path;
  if(watch){
    if(!type?.watchUrl || !type.maxObservers) return send(response, [{ code: 404, msg: 'This game has no watch page to scan' }, null]);
    path = type.watchUrl;
  } else {
    if(!type?.joinUrl) return send(response, [{ code: 404, msg: 'This game has no join page to scan' }, null]);

    // A full game takes no more players, so its code is no longer shared, by QR code or otherwise. Observers hold no seat and are not counted
    const seatsTaken = data.players.filter(player => player.role !== 'observer' && (player.status === 'joined' || player.status === 'invited')).length;
    if(seatsTaken >= type.maxPlayers) return send(response, [{ code: 409, msg: 'This game is full' }, null]);
    path = type.joinUrl;
  }

  try {
    const svg = qrSvg(joinLink({ origin: originOf(request), path, code: data.game.code }));
    response.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    response.setHeader('Cache-Control', 'private, no-store');
    response.send(svg);
  } catch(failure) {
    console.error(`[kempo-game] the QR code for ${request.params?.id} could not be drawn: ${failure?.message || failure}`);
    send(response, [{ code: 500, msg: 'The QR code could not be made' }, null]);
  }
};
