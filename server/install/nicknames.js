import { sql } from 'drizzle-orm';
import { db, isGuestId } from 'kempo/server/sdk.js';

/*
  Version 0.2.0 kept a nickname per player in its own table, `kempoGameProfile`. kempo-profiles replaced that: every person has
  a display name there, guests included, and games show that. This moves what was chosen across and drops the old table.

  For each nickname: a person who already has a display name keeps it (they chose it there, which is newer than anything here),
  and everyone else gets the nickname as their display name, through kempo-profiles' own `updateProfile`, so the same rules
  apply to it as to any display name.

  The table is dropped only when every row was either copied or has nothing to copy. A row that fails (a nickname longer than
  this site now allows, kempo-profiles unreachable) is logged and keeps the table, and the next update tries again. Rows already
  copied are then skipped, since their person has a display name by then, so running it again is safe.

  A row whose person no longer exists (a deleted account, an expired guest) has nothing to copy to, and is not a failure. A guest's
  name is also left behind, and logged, when the site has turned guest display names off, since kempo-profiles refuses it and it
  would never change.

  `profiles` is kempo-profiles' SDK, given by the caller only so a test can replace it.
*/

const TABLE = 'kempoGameProfile';

const present = async () => {
  const [row] = await db.execute(sql`SELECT to_regclass('"kempoGameProfile"') AS found`);
  return Boolean(row?.found);
};

export default async ({ profiles, log = console } = {}) => {
  if(!await present()) return { copied: 0, kept: 0, failed: 0, dropped: false };

  const rows = await db.execute(sql`SELECT "id", "nickname", "guestSessionId" FROM "kempoGameProfile"`);
  const wanted = rows.filter(row => typeof row.nickname === 'string' && row.nickname.trim());

  let sdk = profiles;
  if(wanted.length && !sdk){
    try {
      sdk = await import('kempo-profiles/sdk');
    } catch(error) {
      log.error(`[kempo-game] ${wanted.length} nickname(s) were not moved to kempo-profiles, and ${TABLE} was kept: kempo-profiles could not be loaded (${error?.message || error})`);
      return { copied: 0, kept: 0, failed: wanted.length, dropped: false };
    }
  }

  const result = { copied: 0, kept: 0, failed: 0, dropped: false };

  for(const row of wanted){
    const guest = isGuestId(row.id);
    const guestSessionId = row.guestSessionId || undefined;
    try {
      if(guest && !guestSessionId){
        log.warn(`[kempo-game] the nickname of ${row.id} was left behind: that guest's session is not known`);
        continue;
      }

      const [readError, own] = await sdk.getOwnProfile({ personId: row.id, guestSessionId });
      if(readError?.code === 404) continue;
      if(readError) throw new Error(readError.msg);
      if(own.displayNameChosen){
        result.kept++;
        continue;
      }

      const [error] = await sdk.updateProfile({ personId: row.id, guestSessionId, displayName: row.nickname });
      if(error?.code === 404) continue;
      if(error?.code === 403 && guest){
        log.warn(`[kempo-game] the nickname of guest ${row.id} was left behind: ${error.msg}`);
        continue;
      }
      if(error) throw new Error(`${error.code} ${error.msg}`);
      result.copied++;
    } catch(error) {
      result.failed++;
      log.error(`[kempo-game] the nickname of ${row.id} was not moved to kempo-profiles: ${error?.message || error}`);
    }
  }

  if(result.failed){
    log.error(`[kempo-game] ${result.failed} nickname(s) were not moved, so ${TABLE} was kept. It is tried again on the next update`);
    return result;
  }

  await db.execute(sql`DROP TABLE IF EXISTS "kempoGameProfile"`);
  result.dropped = true;
  return result;
};
