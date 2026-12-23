import { and, asc, eq, ne } from 'drizzle-orm';
import { guestPublicId } from 'kempo/server/sdk.js';
import { kempoGame, kempoGamePlayer } from '../server/db/schema.js';

/*
  An idle guest is being deleted, inside the transaction that deletes it. Whatever they kept goes with them: their place in
  every game. A game they owned goes to the player who has been in it longest, since the others should not lose their game
  because the person who started it never came back, and is deleted only when nobody else is in it.
*/
export default async ({ tx, guestSessionId }) => {
  const guestId = guestPublicId(guestSessionId);
  if(!guestId) return;

  const places = await tx.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.guestSessionId, guestSessionId));

  for(const place of places){
    const [game] = await tx.select().from(kempoGame).where(eq(kempoGame.id, place.gameId)).limit(1);
    await tx.delete(kempoGamePlayer).where(eq(kempoGamePlayer.id, place.id));
    if(!game || game.ownerId !== guestId) continue;

    // Only a player can own a game: someone who is watching is never handed it, and a game only watchers are left in is deleted
    const [next] = await tx.select().from(kempoGamePlayer)
      .where(and(eq(kempoGamePlayer.gameId, game.id), eq(kempoGamePlayer.status, 'joined'), ne(kempoGamePlayer.userId, guestId), ne(kempoGamePlayer.role, 'observer')))
      .orderBy(asc(kempoGamePlayer.joinedAt))
      .limit(1);

    if(next){
      await tx.update(kempoGamePlayer).set({ role: 'owner' }).where(eq(kempoGamePlayer.id, next.id));
      await tx.update(kempoGame).set({ ownerId: next.userId }).where(eq(kempoGame.id, game.id));
    } else {
      await tx.delete(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, game.id));
      await tx.delete(kempoGame).where(eq(kempoGame.id, game.id));
    }
  }
};
