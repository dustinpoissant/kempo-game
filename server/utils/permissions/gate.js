import { getSession, currentUserHasPermission, guestHasPermission, guestPublicId } from 'kempo/server/sdk.js';

/*
  Who is asking, and whether they may. Every route starts here, so a check is never written out
  longhand in one file and forgotten in another.

  Someone asking is either a signed-in user or a guest, a visitor who has not logged in (kempo's guest
  sessions). Either way the route is handed the same thing, so nothing below this file needs to know which:

    { token, user: { id, name, guest }, guestSessionId, restricted }

  For a user, `user.id` is their id. For a guest it is their *public* guest id, `guestPublicId(token)`: a
  one-way hash that starts "guest:", which is also what they are called on the realtime socket and in every
  roster. `token` and `guestSessionId` are the guest's own secret and stay on the server: they are only here
  so that what a guest creates can be moved to their account when they log in.

  A guest may play only if the `system:Guests` group holds `game:play`. Nothing here decides that for the
  site: a site that wants guests grants it, one that does not has no guests playing.

  Membership of a particular game is not decided here. That is enforced by the operations themselves,
  which take the caller as `actorId`, so it holds for the routes and for anything calling the SDK.
*/

export const requireSession = async (request) => {
  const token = request.cookies?.session_token;
  if(token){
    const [error, session] = await getSession({ token });
    if(!error && session?.user){
      return [null, { token, user: { id: session.user.id, name: session.user.name, guest: false }, guestSessionId: null, restricted: false }];
    }
  }

  const guestToken = request.guest?.token;
  if(guestToken){
    return [null, {
      token: guestToken,
      user: { id: guestPublicId(guestToken), name: 'Guest', guest: true },
      guestSessionId: guestToken,
      restricted: Boolean(request.restricted),
    }];
  }

  return [{ code: 401, msg: 'Authentication required' }, null];
};

/*
  Takes the session `requireSession` gave. (A bare session token still works, for a user.)
*/
export const hasPermission = async (session, name) => {
  if(session && typeof session === 'object' && session.user?.guest){
    const [error, allowed] = await guestHasPermission(name, { restricted: session.restricted });
    return Boolean(!error && allowed);
  }
  const [error, allowed] = await currentUserHasPermission(typeof session === 'string' ? session : session?.token, name);
  return Boolean(!error && allowed);
};

export const requirePermission = async (session, name) => {
  if(await hasPermission(session, name)) return [null, true];

  // The reason matters to the person: a guest is told to sign in, not that they lack a permission they could never have asked for
  if(session && typeof session === 'object' && session.user?.guest) return [{ code: 403, msg: 'Guests cannot do that. Sign in to play' }, null];
  return [{ code: 403, msg: 'Insufficient permissions' }, null];
};

/*
  The common case: someone, signed in or a guest, who may play.
*/
export const requirePlayer = async (request) => {
  const [sessionError, session] = await requireSession(request);
  if(sessionError) return [sessionError, null];

  const [permissionError] = await requirePermission(session, 'game:play');
  if(permissionError) return [permissionError, null];

  return [null, session];
};
