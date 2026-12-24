import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, sql, asc, desc } from 'drizzle-orm';
import { db } from 'kempo/server/sdk.js';
import { kempoGame, kempoGamePlayer } from '../../db/schema.js';
import { newCode, codeLengthForAttempt, MAX_CODE_ATTEMPTS } from './code.js';

/*
  The rows, and nothing else: no permission decisions, no rules, no hooks. Everything above this file
  works with plain objects and asks these functions to read and write them.
*/

export const newId = () => randomUUID();

// Postgres reports a unique index violation as 23505, on the error or on its cause depending on the driver
const isUniqueViolation = error => (error?.cause?.code || error?.code) === '23505';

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
export const findGamesForUser = async (userId, { includeEnded = false } = {}) => {
  const rows = await db
    .select({ game: kempoGame, membership: kempoGamePlayer })
    .from(kempoGamePlayer)
    .innerJoin(kempoGame, eq(kempoGame.id, kempoGamePlayer.gameId))
    .where(and(eq(kempoGamePlayer.userId, userId), inArray(kempoGamePlayer.status, ['invited', 'joined']), includeEnded ? undefined : isNull(kempoGame.endedAt)))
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

/* Where a person is seated, in every game (invited ones too): so a change to how they are shown reaches the games they are in. */
export const findPlacesOf = (userId) => db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, userId));

export const insertGame = async ({ id = newId(), type, name, ownerId, settings, state, guest = null }) => {
  const now = new Date();
  for(let attempt = 0; ; attempt++){
    try {
      await db.transaction(async transaction => {
        await transaction.insert(kempoGame).values({ id, type, name, code: newCode(codeLengthForAttempt(attempt)), ownerId, settings, state, stateVersion: 0, createdAt: now, updatedAt: now });
        await transaction.insert(kempoGamePlayer).values({
          id: newId(), gameId: id, userId: ownerId, role: 'owner', status: 'joined',
          invitedBy: null, invitedAt: now, joinedAt: now, data: {},
          guestSessionId: guest?.sessionId || null,
        });
      });
      break;
    } catch(error) {
      if(!isUniqueViolation(error) || attempt >= MAX_CODE_ATTEMPTS - 1) throw error;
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
    // Observers take no seat
    if(rows.filter(row => row.status === 'joined' && row.role !== 'observer').length >= maxPlayers) return false;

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

/*
  Seats someone who joined to watch, if there is room among the observers. The same lock as `seatPlayer`, so two people arriving for
  the last place cannot both get it. No seat is counted or needed. Returns the row, or null when the game has enough observers.
  Someone who had declined an invitation is turned into an observer; the caller has already dealt with a joined or invited row.
*/
export const seatObserver = async ({ gameId, userId, maxObservers, guest = null }) => {
  const now = new Date();
  const seated = await db.transaction(async transaction => {
    await transaction.select({ id: kempoGame.id }).from(kempoGame).where(eq(kempoGame.id, gameId)).for('update');

    const rows = await transaction.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, gameId));
    if(rows.filter(row => row.status === 'joined' && row.role === 'observer').length >= maxObservers) return false;

    const existing = rows.find(row => row.userId === userId);
    if(existing){
      await transaction
        .update(kempoGamePlayer)
        .set({ role: 'observer', status: 'joined', joinedAt: now, ...(guest ? { guestSessionId: guest.sessionId } : {}) })
        .where(and(eq(kempoGamePlayer.gameId, gameId), eq(kempoGamePlayer.userId, userId)));
    } else {
      await transaction.insert(kempoGamePlayer).values({
        id: newId(), gameId, userId, role: 'observer', status: 'joined',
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
