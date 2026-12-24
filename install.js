import { sql } from 'drizzle-orm';
import { db } from 'kempo/server/sdk.js';
import { newCode, codeLengthForAttempt, MAX_CODE_ATTEMPTS } from './server/utils/games/code.js';
import moveNicknames from './server/install/nicknames.js';

/*
  The things kempo cannot do from the schema: indexes, a column added after a table already existed, and the
  data that column needs.

  kempo builds this extension's tables from their column definitions and does not read the indexes declared
  beside them, and it creates missing tables but never alters one. Without the indexes, "is this user already
  in this game" and "which games am I in" would scan the whole membership table, and a site installed before
  game codes existed would have no `code` column at all.

  Idempotent, like everything else in an install. It looks before it creates rather than using
  IF NOT EXISTS alone, because Postgres answers that with a notice on every run.
*/
export default async () => {
  const present = async table => new Set((await db.execute(sql`SELECT indexname FROM pg_indexes WHERE tablename = ${table}`)).map(row => row.indexname));

  const playerIndexes = await present('kempoGamePlayer');
  if(!playerIndexes.has('kempoGamePlayerUnique')){
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "kempoGamePlayerUnique" ON "kempoGamePlayer" ("gameId", "userId")`);
  }
  if(!playerIndexes.has('kempoGamePlayerByUser')){
    await db.execute(sql`CREATE INDEX IF NOT EXISTS "kempoGamePlayerByUser" ON "kempoGamePlayer" ("userId")`);
  }

  // Guest players, added in 0.2.0
  const playerColumns = new Set((await db.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'kempoGamePlayer'`)).map(row => row.column_name));
  if(!playerColumns.has('guestSessionId')) await db.execute(sql`ALTER TABLE "kempoGamePlayer" ADD COLUMN IF NOT EXISTS "guestSessionId" text`);
  if(!(await present('kempoGamePlayer')).has('kempoGamePlayerByGuest')){
    await db.execute(sql`CREATE INDEX IF NOT EXISTS "kempoGamePlayerByGuest" ON "kempoGamePlayer" ("guestSessionId")`);
  }

  // Game codes, added in 0.2.0
  const columns = new Set((await db.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'kempoGame'`)).map(row => row.column_name));
  if(!columns.has('code')) await db.execute(sql`ALTER TABLE "kempoGame" ADD COLUMN IF NOT EXISTS "code" text`);

  // Ended games, added in 0.5.0
  if(!columns.has('endedAt')) await db.execute(sql`ALTER TABLE "kempoGame" ADD COLUMN IF NOT EXISTS "endedAt" timestamp`);

  if(!(await present('kempoGame')).has('kempoGameCode')){
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS "kempoGameCode" ON "kempoGame" ("code")`);
  }

  // A game that was saved before codes existed gets one, so it can be joined the same way as any other.
  const missing = await db.execute(sql`SELECT "id" FROM "kempoGame" WHERE "code" IS NULL`);
  for(const { id } of missing){
    for(let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++){
      try {
        await db.execute(sql`UPDATE "kempoGame" SET "code" = ${newCode(codeLengthForAttempt(attempt))} WHERE "id" = ${id} AND "code" IS NULL`);
        break;
      } catch(error) {
        // Only a collision with another game's code is worth another try
        if((error?.cause?.code || error?.code) !== '23505') throw error;
      }
    }
  }

  // 0.3.0: names come from kempo-profiles. Nicknames chosen under 0.2.0 become display names, then the old table goes.
  await moveNicknames();
};
