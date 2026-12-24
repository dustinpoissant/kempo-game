import { triggerHook, getUserById, getUserByEmail, getGuest, guestPublicId, isGuestId } from 'kempo/server/sdk.js';
import { readConfig } from '../config/settings.js';
import { getType, loadModule } from '../types/types.js';
import { normaliseCode } from './code.js';
import getManager from '../live/getManager.js';
import { findNames } from './people.js';
import {
  findGame, findGameByCode, findPlayers, findPlayer, findGamesForUser, findAllGames, countOwnedGames,
  insertGame, insertInvite, seatPlayer, seatObserver, updatePlayer, deletePlayer, updateGame, deleteGameRows,
} from './store.js';

/*
  The operations on games and their players, as the rest of kempo does them: plain data in, an
  `[error, data]` tuple out, and no HTTP objects anywhere.

  Like kempo-files' SDK these are the *data* operations. Whether the caller may do something is the
  routes' business, with one deliberate exception: pass `actorId` and the rules that belong to a game
  itself (only the owner invites, the owner cannot leave) are enforced here, since those are true
  whoever is asking. Leave it off for server-side code that has already decided it is allowed.
*/

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/*
  Observers are people who joined to watch. They are rows in the same table with the role `observer`, and they take no seat: every
  count of "how many players", "is it full" and "how many seats are taken" is made over `seats(rows)`, which leaves them out.
*/
const isObserver = row => row.role === 'observer';
const seats = rows => rows.filter(row => !isObserver(row));

const notify = async (event, data) => {
  try {
    await triggerHook(event, data);
  } catch(error) {
    console.error(`[kempo-game] a ${event} hook failed: ${error?.message || error}`);
  }
};

/*
  A guard hook throws { code, msg } to refuse. Anything else it throws is a bug in that hook and must not
  leak: the player is told they were refused, and the cause goes to the log.
*/
const guard = async (event, data) => {
  try {
    await triggerHook(event, data, { bail: true });
    return null;
  } catch(error) {
    if(Number.isInteger(error?.code) && error.code >= 400 && error.code < 600 && typeof error.msg === 'string'){
      return { code: error.code, msg: error.msg };
    }
    console.error(`[kempo-game] ${event} failed: ${error?.message || error}`);
    return { code: 403, msg: 'You cannot do that right now' };
  }
};

const summary = row => ({
  id: row.id,
  type: row.type,
  name: row.name,
  code: row.code,
  ownerId: row.ownerId,
  settings: row.settings,
  stateVersion: row.stateVersion,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  savedAt: row.savedAt,
  endedAt: row.endedAt || null,
});

const playerShape = (row, names) => ({
  userId: row.userId,
  name: names.get(row.userId) || 'Player',
  role: row.role,
  status: row.status,
  invitedBy: row.invitedBy,
  invitedAt: row.invitedAt,
  joinedAt: row.joinedAt,
});

const playersOf = async (gameId) => {
  const rows = await findPlayers(gameId);
  const names = await findNames(rows);
  return rows.map(row => playerShape(row, names));
};

/*
  Guests

  A guest, a visitor who has not logged in, plays under their public guest id (`guestPublicId`), which is what every
  other player sees. The routes pass both that id and the guest's own token (`guestSessionId`), which is stored beside the
  player so the game can move to their account when they log in. The two have to agree and the guest has to exist, so no
  one can play as a guest id they do not hold.

  A guest is only ever given with its own token: the public id has to be the one that token makes, and the guest has to
  exist. Returns { sessionId } for a guest, null for a user.
*/
const resolveGuest = async ({ userId, guestSessionId }) => {
  if(!isGuestId(userId)) return [null, null];
  if(typeof guestSessionId !== 'string' || guestPublicId(guestSessionId) !== userId){
    return [{ code: 400, msg: 'A guest has to be given with its own session' }, null];
  }
  const [error] = await getGuest({ token: guestSessionId });
  if(error) return [error.code === 404 ? { code: 404, msg: 'Guest not found' } : error, null];
  return [null, { sessionId: guestSessionId }];
};

/*
  Games
*/

export const createGame = async ({ ownerId, guestSessionId, type, name, settings = {} } = {}) => {
  if(!ownerId) return [{ code: 400, msg: 'An owner is required' }, null];
  if(typeof name !== 'string' || !name.trim() || name.trim().length > 120){
    return [{ code: 400, msg: 'A game needs a name of 1 to 120 characters' }, null];
  }
  if(!isPlainObject(settings)) return [{ code: 400, msg: 'Settings must be an object' }, null];

  const definition = await getType(type);
  if(!definition) return [{ code: 400, msg: `Unknown game type "${type}"` }, null];

  const [guestError, guest] = await resolveGuest({ userId: ownerId, guestSessionId });
  if(guestError) return [guestError, null];
  if(!guest){
    const [ownerError] = await getUserById(ownerId);
    if(ownerError) return [ownerError.code === 404 ? { code: 404, msg: 'Owner not found' } : ownerError, null];
  }

  const config = await readConfig();
  const merged = { ...definition.defaultSettings, ...settings };
  if(Buffer.byteLength(JSON.stringify(merged)) > config.maxSettingsBytes){
    return [{ code: 413, msg: `Settings are over the ${config.maxSettingsBytes} byte limit` }, null];
  }
  if(config.maxGamesPerUser > 0 && await countOwnedGames(ownerId) >= config.maxGamesPerUser){
    return [{ code: 429, msg: `You can own at most ${config.maxGamesPerUser} games` }, null];
  }

  let state = {};
  try {
    const module = await loadModule(definition);
    if(typeof module.onCreate === 'function'){
      state = await module.onCreate({ settings: structuredClone(merged), ownerId });
      if(state === undefined) state = {};
    }
  } catch(error) {
    console.error(`[kempo-game] ${definition.id} onCreate failed: ${error?.message || error}`);
    return [{ code: 500, msg: 'The game could not be set up' }, null];
  }
  if(!isPlainObject(state)) return [{ code: 500, msg: 'The game could not be set up' }, null];
  if(Buffer.byteLength(JSON.stringify(state)) > config.maxStateBytes){
    return [{ code: 413, msg: `The starting state is over the ${config.maxStateBytes} byte limit` }, null];
  }

  const row = await insertGame({ type: definition.id, name: name.trim(), ownerId, settings: merged, state, guest });
  await notify('game:created', { gameId: row.id, type: row.type, ownerId });
  return [null, { game: summary(row) }];
};

export const getGame = async ({ gameId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  return [null, { game: { ...summary(row), state: row.state }, players: await playersOf(gameId), live: Boolean(getManager().get(gameId)) }];
};

/* `includeEnded` adds the games their owner ended (each has `endedAt`), which are otherwise left out: a person's history */
export const listGames = async ({ userId, includeEnded = false } = {}) => {
  if(!userId) return [{ code: 400, msg: 'A user is required' }, null];

  const manager = getManager();
  const rows = await findGamesForUser(userId, { includeEnded });
  const games = [];
  for(const { game, membership } of rows){
    const players = await findPlayers(game.id);
    games.push({
      ...summary(game),
      membership: { role: membership.role, status: membership.status, invitedBy: membership.invitedBy, invitedAt: membership.invitedAt },
      playerCount: seats(players).filter(player => player.status === 'joined').length,
      // Joined and invited together: a pending invitation holds its seat, so this is what decides whether the game is full
      seatsTaken: seats(players).filter(player => player.status === 'joined' || player.status === 'invited').length,
      observerCount: players.filter(player => isObserver(player) && player.status === 'joined').length,
      live: Boolean(manager.get(game.id)),
    });
  }
  return [null, { games }];
};

export const listAllGames = async ({ limit, offset } = {}) => {
  const manager = getManager();
  const rows = await findAllGames({ limit, offset });
  const games = [];
  for(const row of rows){
    const players = await findPlayers(row.id);
    games.push({ ...summary(row), playerCount: seats(players).filter(player => player.status === 'joined').length, live: Boolean(manager.get(row.id)) });
  }
  return [null, { games }];
};

export const updateGameDetails = async ({ gameId, actorId, name, settings } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(actorId && actorId !== row.ownerId) return [{ code: 403, msg: 'Only the owner can change a game' }, null];

  const values = {};
  if(name !== undefined){
    if(typeof name !== 'string' || !name.trim() || name.trim().length > 120){
      return [{ code: 400, msg: 'A game needs a name of 1 to 120 characters' }, null];
    }
    values.name = name.trim();
  }
  if(settings !== undefined){
    if(!isPlainObject(settings)) return [{ code: 400, msg: 'Settings must be an object' }, null];
    const config = await readConfig();
    if(Buffer.byteLength(JSON.stringify(settings)) > config.maxSettingsBytes){
      return [{ code: 413, msg: `Settings are over the ${config.maxSettingsBytes} byte limit` }, null];
    }
    values.settings = settings;
  }
  if(!Object.keys(values).length) return [{ code: 400, msg: 'Nothing to change' }, null];

  const updated = await updateGame(gameId, values);
  getManager().settingsChanged(gameId, updated.settings, updated.name);
  return [null, { game: summary(updated) }];
};

/*
  The owner ends a game. It is not deleted: the row, its players and its last saved state stay (so it can be shown as history), but it
  is no longer joinable, openable or inviteable (410 "This game has ended"), it is left out of `listGames`, and it is stopped if it is
  running, which closes every connection to it. The end is marked before the game is stopped so that a client reconnecting a moment
  later is refused instead of waking it up again. Ending an ended game changes nothing.
*/
export const endGame = async ({ gameId, actorId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(actorId && actorId !== row.ownerId) return [{ code: 403, msg: 'Only the owner can end a game' }, null];
  if(row.endedAt) return [null, { game: summary(row) }];

  const updated = await updateGame(gameId, { endedAt: new Date() });
  const live = getManager().get(gameId);
  if(live) await getManager().end(live, { reason: 'owner_ended', save: true });
  await notify('game:ended_by_owner', { gameId, type: row.type, ownerId: row.ownerId });
  return [null, { game: summary(updated) }];
};

export const deleteGame = async ({ gameId, actorId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(actorId && actorId !== row.ownerId) return [{ code: 403, msg: 'Only the owner can delete a game' }, null];

  const live = getManager().get(gameId);
  if(live) await getManager().end(live, { reason: 'deleted', save: false });

  await deleteGameRows(gameId);
  await notify('game:deleted', { gameId, type: row.type, ownerId: row.ownerId });
  return [null, { deleted: true }];
};

/*
  Players
*/

export const invitePlayer = async ({ gameId, userId, email, invitedBy } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(invitedBy && invitedBy !== row.ownerId) return [{ code: 403, msg: 'Only the owner can invite players' }, null];

  let target = userId;
  if(!target){
    if(typeof email !== 'string' || !email.trim()) return [{ code: 400, msg: 'A user or an email is required' }, null];
    let [error, found] = await getUserByEmail(email.trim());
    if(error?.code === 404) [error, found] = await getUserByEmail(email.trim().toLowerCase());
    if(error) return [error.code === 404 ? { code: 404, msg: 'No account has that email' } : error, null];
    target = found.id;
  } else {
    const [error] = await getUserById(target);
    if(error) return [error.code === 404 ? { code: 404, msg: 'User not found' } : error, null];
  }

  if(row.endedAt) return [{ code: 410, msg: 'This game has ended' }, null];
  const definition = await getType(row.type);
  if(!definition) return [{ code: 409, msg: `This game's type "${row.type}" is not installed or is disabled` }, null];

  const players = await findPlayers(gameId);
  const existing = players.find(player => player.userId === target);
  if(existing && existing.status === 'joined' && isObserver(existing)) return [{ code: 409, msg: 'That user is watching this game, and has to leave it before they can be invited to play' }, null];
  if(existing && existing.status === 'joined') return [{ code: 409, msg: 'That user is already in this game' }, null];
  if(existing && existing.status === 'invited') return [{ code: 409, msg: 'That user has already been invited' }, null];

  const taken = seats(players).filter(player => player.status === 'joined' || player.status === 'invited').length;
  if(taken >= definition.maxPlayers) return [{ code: 409, msg: `This game is full (${definition.maxPlayers} players)` }, null];

  const player = existing
    ? await updatePlayer(gameId, target, { status: 'invited', invitedBy: invitedBy || row.ownerId, invitedAt: new Date(), joinedAt: null })
    : await insertInvite({ gameId, userId: target, invitedBy: invitedBy || row.ownerId });

  await notify('game:player_invited', { gameId, type: row.type, userId: target, invitedBy: player.invitedBy });
  return [null, { player: playerShape(player, await findNames([player])) }];
};

export const acceptInvite = async ({ gameId, userId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(row.endedAt) return [{ code: 410, msg: 'This game has ended' }, null];

  const membership = await findPlayer(gameId, userId);
  if(!membership || membership.status === 'declined') return [{ code: 404, msg: 'You have not been invited to this game' }, null];
  if(membership.status === 'joined') return [null, { player: playerShape(membership, await findNames([membership])) }];

  const definition = await getType(row.type);
  if(!definition) return [{ code: 409, msg: `This game's type "${row.type}" is not installed or is disabled` }, null];

  const players = await findPlayers(gameId);
  if(seats(players).filter(player => player.status === 'joined').length >= definition.maxPlayers){
    return [{ code: 409, msg: 'This game is full' }, null];
  }

  const refusal = await guard('game:before_join', { gameId, type: row.type, userId, stage: 'accept', observer: false });
  if(refusal) return [refusal, null];

  const player = await updatePlayer(gameId, userId, { status: 'joined', joinedAt: new Date() });
  await getManager().refresh(gameId);
  await notify('game:player_joined', { gameId, type: row.type, userId });
  return [null, { player: playerShape(player, await findNames([player])) }];
};

/*
  Joining with a code. The code is what a player shares ("join my game: K7MQ4D"), so the person who has it needs no
  invitation, only room. Someone already in the game gets it back unchanged, so a link or a code can be used twice.
  Someone who was invited, or who declined, is simply seated. The same guard as accepting an invitation applies, and a
  full game is a 409.
*/
export const joinByCode = async ({ code, userId, guestSessionId, observe = false } = {}) => {
  if(!userId) return [{ code: 400, msg: 'A user is required' }, null];
  const normalised = normaliseCode(code);
  if(!normalised) return [{ code: 400, msg: 'That is not a game code. A code is four to ten letters and numbers' }, null];

  const row = await findGameByCode(normalised);
  if(!row) return [{ code: 404, msg: 'No game has that code' }, null];
  if(row.endedAt) return [{ code: 410, msg: 'This game has ended' }, null];

  const [guestError, guest] = await resolveGuest({ userId, guestSessionId });
  if(guestError) return [guestError, null];
  if(!guest){
    const [userError] = await getUserById(userId);
    if(userError) return [userError.code === 404 ? { code: 404, msg: 'User not found' } : userError, null];
  }

  /*
    A player is a player and an observer is an observer: neither becomes the other without leaving first. Someone who is already in
    gets their place back unchanged when asking for the same or for observing (so a link opened twice, or a TV page opened by
    someone who is playing, is harmless), and is told so when a watcher asks to play.
  */
  const existing = await findPlayer(row.id, userId);
  if(existing?.status === 'joined'){
    if(isObserver(existing) && observe !== true){
      return [{ code: 409, msg: 'You are watching this game. Leave it before you join to play' }, null];
    }
    return [null, { game: summary(row), player: playerShape(existing, await findNames([existing])), joined: false }];
  }

  const definition = await getType(row.type);
  if(!definition) return [{ code: 409, msg: `This game's type "${row.type}" is not installed or is disabled` }, null];

  if(observe === true) return joinAsObserver({ row, definition, existing, userId, guest });

  const refusal = await guard('game:before_join', { gameId: row.id, type: row.type, userId, stage: 'accept', observer: false });
  if(refusal) return [refusal, null];

  const player = await seatPlayer({ gameId: row.id, userId, maxPlayers: definition.maxPlayers, guest });
  if(!player) return [{ code: 409, msg: 'This game is full' }, null];

  await getManager().refresh(row.id);
  await notify('game:player_joined', { gameId: row.id, type: row.type, userId });
  return [null, { game: summary(row), player: playerShape(player, await findNames([player])), joined: true }];
};

/*
  Joining to watch. No seat is taken or needed (so a game that is full can still be watched), only a type that allows observers and
  room among them. Someone holding an invitation to play has to answer it first, rather than have it quietly turned into something else.
*/
const joinAsObserver = async ({ row, definition, existing, userId, guest }) => {
  if(!definition.maxObservers) return [{ code: 409, msg: 'This game does not allow observers' }, null];
  if(existing?.status === 'invited') return [{ code: 409, msg: 'You have been invited to play this game: accept or decline the invitation first' }, null];

  const refusal = await guard('game:before_join', { gameId: row.id, type: row.type, userId, stage: 'observe', observer: true });
  if(refusal) return [refusal, null];

  const player = await seatObserver({ gameId: row.id, userId, maxObservers: definition.maxObservers, guest });
  if(!player) return [{ code: 409, msg: 'This game has enough observers' }, null];

  await getManager().refresh(row.id);
  await notify('game:observer_joined', { gameId: row.id, type: row.type, userId });
  return [null, { game: summary(row), player: playerShape(player, await findNames([player])), joined: true }];
};

export const declineInvite = async ({ gameId, userId } = {}) => {
  const membership = await findPlayer(gameId, userId);
  if(!membership || membership.status !== 'invited') return [{ code: 404, msg: 'You have not been invited to this game' }, null];
  await updatePlayer(gameId, userId, { status: 'declined' });
  return [null, { declined: true }];
};

export const removePlayer = async ({ gameId, userId, actorId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];

  const membership = await findPlayer(gameId, userId);
  if(!membership) return [{ code: 404, msg: 'That user is not in this game' }, null];
  if(userId === row.ownerId){
    return [{ code: 409, msg: 'The owner cannot leave a game: transfer ownership first, or delete the game' }, null];
  }
  if(actorId && actorId !== userId && actorId !== row.ownerId){
    return [{ code: 403, msg: 'Only the owner can remove another player' }, null];
  }

  await deletePlayer(gameId, userId);
  await getManager().refresh(gameId);
  await notify(isObserver(membership) ? 'game:observer_left' : 'game:player_left', { gameId, type: row.type, userId, reason: actorId && actorId !== userId ? 'removed' : 'left' });
  return [null, { removed: true }];
};

export const leaveGame = ({ gameId, userId } = {}) => removePlayer({ gameId, userId, actorId: userId });

export const transferOwnership = async ({ gameId, toUserId, actorId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];
  if(actorId && actorId !== row.ownerId) return [{ code: 403, msg: 'Only the owner can transfer a game' }, null];
  if(toUserId === row.ownerId) return [{ code: 409, msg: 'That user already owns this game' }, null];

  const target = await findPlayer(gameId, toUserId);
  if(!target || target.status !== 'joined' || isObserver(target)) return [{ code: 409, msg: 'A game can only be transferred to a player who has joined it' }, null];

  await updatePlayer(gameId, row.ownerId, { role: 'player' });
  await updatePlayer(gameId, toUserId, { role: 'owner' });
  await updateGame(gameId, { ownerId: toUserId });
  await getManager().refresh(gameId);
  await notify('game:ownership_changed', { gameId, type: row.type, from: row.ownerId, to: toUserId });
  return [null, { ownerId: toUserId }];
};

/*
  Playing
*/

/*
  Makes the game live on this process if it is not already, and says which channel to subscribe to. The
  channel exists before this returns, so a client that subscribes straight away is not refused for being
  early. Only a player who has joined may ask.
*/
export const joinGame = async ({ gameId, userId } = {}) => {
  const row = await findGame(gameId);
  if(!row) return [{ code: 404, msg: 'Game not found' }, null];

  const membership = await findPlayer(gameId, userId);
  if(!membership || membership.status !== 'joined') return [{ code: 403, msg: 'You are not a player in this game' }, null];

  const refusal = await guard('game:before_join', { gameId, type: row.type, userId, stage: 'play', observer: isObserver(membership) });
  if(refusal) return [refusal, null];

  const [error, live] = await getManager().start(gameId);
  if(error) return [error, null];

  return [null, { gameId, channel: live.channel, type: live.type.id, name: live.name, tickRate: live.type.tickRate }];
};

export const saveGame = async ({ gameId } = {}) => {
  const live = getManager().get(gameId);
  if(!live) return [{ code: 409, msg: 'Only a game that is running can be saved' }, null];
  return getManager().save(live, { reason: 'manual' });
};

export const getSession = ({ gameId } = {}) => getManager().get(gameId)?.api || null;
