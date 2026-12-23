import { and, eq, inArray } from 'drizzle-orm';
import { guestPublicId } from 'kempo/server/sdk.js';
import { kempoGame, kempoGamePlayer, kempoGameProfile } from '../server/db/schema.js';

/*
  A guest logged in or registered, and everything they own moves to their account. Kempo fires this inside the same
  transaction as the merge and undoes the whole merge if it throws, so every write goes through `tx` and nothing here
  may leave a game half moved.

  A guest's place in a game becomes the user's place in it. If the user is already in that game (they were invited, or they
  joined from this account on another device), the two places become one, and keeping the owner's role wins: a game never
  loses its owner because its owner logged in.

  It returns the games it changed. A game running right now still has the guest's public id as a player, so
  guest-merged-committed asks it to look at the table again once this has committed.
*/
export default async ({ tx, guestSessionId, userId }) => {
  const guestId = guestPublicId(guestSessionId);
  if(!guestId) return { gameIds: [] };

  const places = await tx.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.guestSessionId, guestSessionId));
  const owned = await tx.select({ id: kempoGame.id }).from(kempoGame).where(eq(kempoGame.ownerId, guestId));
  const gameIds = [...new Set([...places.map(place => place.gameId), ...owned.map(game => game.id)])];

  for(const place of places){
    const [existing] = await tx.select().from(kempoGamePlayer)
      .where(and(eq(kempoGamePlayer.gameId, place.gameId), eq(kempoGamePlayer.userId, userId)))
      .limit(1);

    if(!existing){
      await tx.update(kempoGamePlayer)
        .set({ userId, guestSessionId: null })
        .where(eq(kempoGamePlayer.id, place.id));
      continue;
    }

    // One place, not two: the user's own, with the better of the two roles and the earlier join
    await tx.update(kempoGamePlayer)
      .set({
        role: place.role === 'owner' ? 'owner' : existing.role,
        status: 'joined',
        joinedAt: existing.joinedAt && place.joinedAt ? (existing.joinedAt < place.joinedAt ? existing.joinedAt : place.joinedAt) : (existing.joinedAt || place.joinedAt),
      })
      .where(eq(kempoGamePlayer.id, existing.id));
    await tx.delete(kempoGamePlayer).where(eq(kempoGamePlayer.id, place.id));
  }

  // The nickname the guest chose comes too, unless the account already has one of its own
  const [guestProfile] = await tx.select().from(kempoGameProfile).where(eq(kempoGameProfile.id, guestId)).limit(1);
  if(guestProfile){
    const [mine] = await tx.select().from(kempoGameProfile).where(eq(kempoGameProfile.id, userId)).limit(1);
    if(!mine?.nickname && guestProfile.nickname){
      const now = new Date();
      await tx.insert(kempoGameProfile)
        .values({ id: userId, nickname: guestProfile.nickname, guestSessionId: null, updatedAt: now })
        .onConflictDoUpdate({ target: kempoGameProfile.id, set: { nickname: guestProfile.nickname, updatedAt: now } });
    }
    await tx.delete(kempoGameProfile).where(eq(kempoGameProfile.id, guestId));
  }

  if(owned.length){
    await tx.update(kempoGame).set({ ownerId: userId }).where(inArray(kempoGame.id, owned.map(game => game.id)));
  }

  return { gameIds };
};
