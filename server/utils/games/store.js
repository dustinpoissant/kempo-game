import { randomUUID } from 'crypto';
import { and, eq, inArray, sql, asc, desc } from 'drizzle-orm';
import { db, schema } from 'kempo/server/sdk.js';
import { kempoGame, kempoGamePlayer, kempoGameProfile } from '../../db/schema.js';
import { isGuestId } from 'kempo/server/sdk.js';
import { newCode } from './code.js';

/*
  The rows, and nothing else: no permission decisions, no rules, no hooks. Everything above this file
  works with plain objects and asks these functions to read and write them.
*/

export const newId = () => randomUUID();

export const findGame = async (gameId) => {
  if(!gameId) return null;
  const [row] = await db.select().from(kempoGame).where(eq(kempoGame.id, gameId)).limit(1);
  return row || null;
};

export const findGameByCode = async (code) => {
  if(!code) return null;
  const [row] = await db.select().from(kempoGame).where(eq(kempoGame.code, code)).limit(1);
  return row || null;
};

export const findPlayers = (gameId) => db
  .select()
  .from(kempoGamePlayer)
  .where(eq(kempoGamePlayer.gameId, gameId))
  .orderBy(asc(kempoGamePlayer.invitedAt));

export const findPlayer = async (gameId, userId) => {
  const [row] = await db
    .select()
    .from(kempoGamePlayer)
    .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)))
    .limit(1);
  return row || null;
};

/*
  Every game a user is in, or has been invited to, with their own membership beside it. A game whose
  invitation was declined is left out: it is no longer anything to do with them.
*/
export const findGamesForUser = async (userId) => {
  const rows = await db
    .select({ game: kempoGame, membership: kempoGamePlayer })
    .from(kempoGamePlayer)
    .innerJoin(kempoGame, eq(kempoGame.id, kempoGamePlayer.gameId))
    .where(and(eq(kempoGamePlayer.userId, userId), inArray(kempoGamePlayer.status, ['invited', 'joined'])))
    .orderBy(desc(kempoGame.updatedAt));
  return rows;
};

export const findAllGames = ({ limit = 200, offset = 0 } = {}) => db
  .select()
  .from(kempoGame)
  .orderBy(desc(kempoGame.updatedAt))
  .limit(limit)
  .offset(offset);

export const countOwnedGames = async (ownerId) => {
  const [row] = await db.select({ n: sql`count(*)::int` }).from(kempoGame).where(eq(kempoGame.ownerId, ownerId));
  return row.n;
};

/*
  Names for a set of user ids: the account's name. Only what a screen needs to draw a player; never an email or
  anything else, so nothing here can leak into a payload meant for other players.
*/
export const findUserNames = async (userIds) => {
  const names = new Map();
  const ids = [...new Set(userIds.filter(id => !isGuestId(id)))];
  if(!ids.length) return names;
  const rows = await db
    .select({ id: schema.user.id, name: schema.user.name })
    .from(schema.user)
    .where(inArray(schema.user.id, ids));
  for(const row of rows) names.set(row.id, row.name);
  return names;
};

/* The nickname each of these players has chosen, by id. Players without one are not in the map. */
export const findNicknames = async (ids) => {
  const nicknames = new Map();
  const unique = [...new Set(ids)];
  if(!unique.length) return nicknames;
  const rows = await db
    .select({ id: kempoGameProfile.id, nickname: kempoGameProfile.nickname })
    .from(kempoGameProfile)
    .where(inArray(kempoGameProfile.id, unique));
  for(const row of rows){
    if(row.nickname) nicknames.set(row.id, row.nickname);
  }
  return nicknames;
};

export const setNicknameRow = async ({ id, guestSessionId, nickname }) => {
  const now = new Date();
  await db.insert(kempoGameProfile)
    .values({ id, nickname, guestSessionId: guestSessionId || null, updatedAt: now })
    .onConflictDoUpdate({ target: kempoGameProfile.id, set: { nickname, guestSessionId: guestSessionId || null, updatedAt: now } });
};

export const deleteProfile = (id) => db.delete(kempoGameProfile).where(eq(kempoGameProfile.id, id));

/* Where a player is seated, in every game: so a nickname change can be shown in the games they are in. */
export const findPlacesOf = (userId) => db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, userId));

/*
  What each player is called, by id: their nickname if they chose one, otherwise their account's name, otherwise, for a
  guest, "Guest" and four characters of their id, so two guests are never alike.
*/
export const guestDefaultName = (id) => `Guest ${id.slice(-4).toUpperCase()}`;

export const findNames = async (rows) => {
  const ids = [...new Set(rows.map(row => row.userId))];
  const [accounts, nicknames] = await Promise.all([findUserNames(ids), findNicknames(ids)]);
  const names = new Map();
  for(const id of ids){
    const name = nicknames.get(id) || accounts.get(id) || (isGuestId(id) ? guestDefaultName(id) : null);
    if(name) names.set(id, name);
  }
  return names;
};

export const insertGame = async ({ id = newId(), type, name, ownerId, settings, state, guest = null }) => {
  const now = new Date();
  for(let attempt = 0; ; attempt++){
    try {
      await db.transaction(async transaction => {
        await transaction.insert(kempoGame).values({ id, type, name, code: newCode(), ownerId, settings, state, stateVersion: 0, createdAt: now, updatedAt: now });
        await transaction.insert(kempoGamePlayer).values({
          id: newId(), gameId: id, userId: ownerId, role: 'owner', status: 'joined',
          invitedBy: null, invitedAt: now, joinedAt: now, data: {},
          guestSessionId: guest?.sessionId || null,
        });
      });
      break;
    } catch(error) {
      if(!isUniqueViolation(error) || attempt >= 9) throw error;
    }
  }
  return findGame(id);
};

/*
  Seats a player who joined with a code, if there is room. The game row is locked for the length of the check
  so two people arriving for the last seat at once cannot both get it. Returns the player, or null when the game
  is full.
*/
export const seatPlayer = async ({ gameId, userId, maxPlayers, guest = null }) => {
  const now = new Date();
  const seated = await db.transaction(async transaction => {
    await transaction.select({ id: kempoGame.id }).from(kempoGame).where(eq(kempoGame.id, gameId)).for('update');

    const rows = await transaction.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, gameId));
    if(rows.filter(row => row.status === 'joined').length >= maxPlayers) return false;

    const existing = rows.find(row => row.userId === userId);
    if(existing){
      await transaction
        .update(kempoGamePlayer)
        .set({ status: 'joined', joinedAt: now, ...(guest ? { guestSessionId: guest.sessionId } : {}) })
        .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)));
    } else {
      await transaction.insert(kempoGamePlayer).values({
        id: newId(), gameId, userId, role: 'player', status: 'joined',
        invitedBy: null, invitedAt: now, joinedAt: now, data: {},
        guestSessionId: guest?.sessionId || null,
      });
    }
    return true;
  });
  return seated ? findPlayer(gameId, userId) : null;
};

export const insertInvite = async ({ gameId, userId, invitedBy }) => {
  const now = new Date();
  await db.insert(kempoGamePlayer).values({
    id: newId(), gameId, userId, role: 'player', status: 'invited',
    invitedBy, invitedAt: now, joinedAt: null, data: {},
  });
  return findPlayer(gameId, userId);
};

export const updatePlayer = async (gameId, userId, values) => {
  await db
    .update(kempoGamePlayer)
    .set(values)
    .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)));
  return findPlayer(gameId, userId);
};

export const deletePlayer = (gameId, userId) => db
  .delete(kempoGamePlayer)
  .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)));

export const updateGame = async (gameId, values) => {
  await db.update(kempoGame).set({ ...values, updatedAt: new Date() }).where(eq(kempoGame.id, gameId));
  return findGame(gameId);
};

export const deleteGameRows = async (gameId) => {
  await db.transaction(async transaction => {
    await transaction.delete(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, gameId));
    await transaction.delete(kempoGame).where(eq(kempoGame.id, gameId));
  });
};

/*
  The save. It only lands if the version in the database is the one this process last read, and then
  bumps it, so two processes that both believe they are hosting a game cannot overwrite each other.
  Returns the new version, or null when someone else got there first.

  The players' own data goes in the same transaction: a save is one moment, not two.
*/
export const saveState = async ({ gameId, state, expectedVersion, players }) => {
  return db.transaction(async transaction => {
    const now = new Date();
    const updated = await transaction
      .update(kempoGame)
      .set({ state, stateVersion: expectedVersion + 1, savedAt: now, updatedAt: now })
      .where(and(eq(kempoGame.id, gameId), eq(kempoGame.stateVersion, expectedVersion)))
      .returning({ stateVersion: kempoGame.stateVersion });

    if(!updated.length) return null;

    for(const { userId, data } of players){
      await transaction
        .update(kempoGamePlayer)
        .set({ data })
        .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)));
    }
    return updated[0].stateVersion;
  });
};
