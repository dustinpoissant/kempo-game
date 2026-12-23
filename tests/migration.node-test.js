import { eq, sql } from 'drizzle-orm';

import { createGuest, db as kempoDb, schema, guestPublicId } from 'kempo/server/sdk.js';
import { getPeople, updateProfile } from 'kempo-profiles/sdk';
import {
  databaseReachable, skipped, install, uninstall, purgeData, makeUser, setProfilesConfig, expect, db,
} from './helpers/harness.js';
import moveNicknames from '../server/install/nicknames.js';
import update from '../update.js';

/*
  Moving a site from 0.2.0, where each player had a nickname in a table of this extension, to display names in kempo-profiles.
  The old table is made here by hand, exactly as 0.2.0 declared it, since this version no longer has it in its schema.
*/

const ok = ([error, data], what) => {
  expect(error === null, `${what} should succeed, got ${JSON.stringify(error)}`);
  return data;
};

const tokens = [];
const newGuest = async () => {
  const [error, created] = await createGuest();
  expect(!error, 'could not start a guest');
  tokens.push(created.token);
  return { token: created.token, id: guestPublicId(created.token) };
};

const createLegacyTable = async () => {
  await db.execute(sql`DROP TABLE IF EXISTS "kempoGameProfile"`);
  await db.execute(sql`CREATE TABLE "kempoGameProfile" ("id" text PRIMARY KEY, "nickname" text, "guestSessionId" text, "updatedAt" timestamp NOT NULL)`);
  await db.execute(sql`CREATE INDEX "kempoGameProfileByGuest" ON "kempoGameProfile" ("guestSessionId")`);
};

const addNickname = (id, nickname, guestSessionId = null) => db.execute(sql`INSERT INTO "kempoGameProfile" ("id", "nickname", "guestSessionId", "updatedAt") VALUES (${id}, ${nickname}, ${guestSessionId}, now())`);

const tableExists = async () => Boolean((await db.execute(sql`SELECT to_regclass('"kempoGameProfile"') AS found`))[0].found);

const nameOf = async id => ok(await getPeople([id]), 'looking someone up')[0].displayName;

const logger = () => {
  const lines = { error: [], warn: [] };
  return { lines, error: message => lines.error.push(message), warn: message => lines.warn.push(message) };
};

const suite = () => ({
  'nicknames become display names, a display name already chosen wins, and the old table goes': async ({ pass }) => {
    await purgeData();
    await createLegacyTable();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const zed = await newGuest();
    const yan = await newGuest();
    ok(await updateProfile({ personId: bob.id, displayName: 'Robert' }), 'bob already has a display name');

    await addNickname(ann.id, 'Annie');
    await addNickname(bob.id, 'Bobby');
    await addNickname(cat.id, null);                       // chose and cleared: nothing to move
    await addNickname(zed.id, 'Zed', zed.token);
    await addNickname('no-such-user', 'Ghost');            // an account deleted since: nothing to move to
    await addNickname(yan.id, 'Yan');                      // a guest row with no session: it cannot be moved to anyone

    const log = logger();
    const result = await moveNicknames({ log });

    expect(result.dropped === true && result.failed === 0, `nothing failed, so the table goes, got ${JSON.stringify(result)}`);
    expect(result.copied === 2 && result.kept === 1, `two copied and one kept, got ${JSON.stringify(result)}`);
    expect(!await tableExists(), 'the old table is dropped');
    expect(await nameOf(ann.id) === 'Annie', 'ann\'s nickname is her display name');
    expect(await nameOf(bob.id) === 'Robert', 'bob\'s own display name was not overwritten');
    expect(await nameOf(cat.id) === cat.name, 'a cleared nickname is not copied: the account name shows');
    expect(await nameOf(zed.id) === 'Zed', 'a guest\'s nickname is their display name');
    expect(log.lines.error.length === 0 && log.lines.warn.length === 1 && log.lines.warn[0].includes(yan.id), `the guest it could not place was said so, got ${JSON.stringify(log.lines)}`);

    // Idempotent: again, with no table, and through the update itself
    expect(await moveNicknames({ log }).then(again => again.dropped === false && again.copied === 0), 'a second run finds nothing to do');
    await update();
    await update();
    expect(await nameOf(ann.id) === 'Annie' && await nameOf(bob.id) === 'Robert' && await nameOf(zed.id) === 'Zed', 'and the names are as they were');
    expect(!await tableExists(), 'and no table comes back');
    pass('migration');
  },

  'update.js moves the nicknames too, since that is how a site gets this version': async ({ pass }) => {
    await purgeData();
    await createLegacyTable();
    const ann = await makeUser('ann');
    await addNickname(ann.id, 'Annie');

    await update();
    expect(await nameOf(ann.id) === 'Annie' && !await tableExists(), 'updating copied the nickname and dropped the table');
    pass('update');
  },

  'a nickname that cannot be copied keeps the table, and the next run finishes the job without redoing the rest': async ({ pass }) => {
    await purgeData();
    await createLegacyTable();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    await addNickname(ann.id, 'Annie');
    await addNickname(bob.id, 'Bobby the very long nickname');

    // The site has since limited display names to ten characters, so bob's cannot be kept as it was
    await setProfilesConfig('display_name_max_length', 10);
    const log = logger();
    const first = await moveNicknames({ log });
    expect(first.dropped === false && first.failed === 1 && first.copied === 1, `one copied, one failed, table kept, got ${JSON.stringify(first)}`);
    expect(await tableExists(), 'the table is still there');
    expect(await nameOf(ann.id) === 'Annie', 'the one that could be copied was');
    expect(await nameOf(bob.id) === bob.name, 'the other still shows the account name');
    expect(log.lines.error.some(line => line.includes(bob.id)) && log.lines.error.some(line => /kept/.test(line)), `and the failure is logged, got ${JSON.stringify(log.lines.error)}`);

    // Still failing: still kept, and Annie is not touched
    ok(await updateProfile({ personId: ann.id, displayName: 'Anne' }), 'ann changing hers meanwhile');
    expect((await moveNicknames({ log: logger() })).dropped === false, 'still failing, still kept');
    expect(await nameOf(ann.id) === 'Anne', 'a display name changed since is not put back to the old nickname');

    await setProfilesConfig('display_name_max_length', 40);
    const last = await moveNicknames({ log: logger() });
    expect(last.dropped === true && last.copied === 1 && last.kept === 1, `now the rest is copied and the table goes, got ${JSON.stringify(last)}`);
    expect(await nameOf(bob.id) === 'Bobby the very long nickname' && await nameOf(ann.id) === 'Anne', 'with every name as it should be');
    expect(!await tableExists(), 'the table is dropped');
    pass('failed copy');
  },

  'if kempo-profiles cannot be asked, nothing is dropped': async ({ pass }) => {
    await purgeData();
    await createLegacyTable();
    const ann = await makeUser('ann');
    await addNickname(ann.id, 'Annie');

    const throwing = { getOwnProfile: async () => { throw new Error('profiles is down'); }, updateProfile: async () => [null, {}] };
    const log = logger();
    const result = await moveNicknames({ profiles: throwing, log });
    expect(result.dropped === false && result.failed === 1 && await tableExists(), `a call that throws keeps the table, got ${JSON.stringify(result)}`);
    expect(log.lines.error.some(line => line.includes('profiles is down')), 'and says why');

    const refusing = { getOwnProfile: async () => [null, { displayNameChosen: null }], updateProfile: async () => [{ code: 500, msg: 'broken' }, null] };
    const again = await moveNicknames({ profiles: refusing, log: logger() });
    expect(again.dropped === false && again.failed === 1 && await tableExists(), 'an error answer keeps the table too');

    // And a table with nothing to copy has nothing to ask kempo-profiles for
    await db.execute(sql`DELETE FROM "kempoGameProfile"`);
    expect((await moveNicknames({ profiles: throwing, log: logger() })).dropped === true, 'an empty table is simply dropped');
    pass('unreachable');
  },
});

export default databaseReachable
  ? {
    'setup: install kempo-profiles, kempo-game and the test game': async ({ pass }) => {
      await install();
      pass('installed');
    },
    ...suite(),
    'cleanup: remove everything the suite created': async ({ pass }) => {
      await db.execute(sql`DROP TABLE IF EXISTS "kempoGameProfile"`).catch(() => {});
      for(const token of tokens.splice(0)) await kempoDb.delete(schema.guestSession).where(eq(schema.guestSession.token, token)).catch(() => {});
      await uninstall();
      pass('removed');
    },
  }
  : skipped('migration');
