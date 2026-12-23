import { eq } from 'drizzle-orm';
import { db as kempoDb, schema } from 'kempo/server/sdk.js';
import { readFile } from 'fs/promises';
import path from 'path';
import {
  databaseReachable, skipped, uninstall, prepare, installAll, root, expect, GAME_EXTENSION, PROFILES_EXTENSION, FIXTURE,
} from './helpers/harness.js';

/*
  kempo-game cannot show anyone's name without kempo-profiles, so kempo refuses to install it, and to enable it, until
  kempo-profiles is installed and enabled. This is kempo's own check, run against what kempo-game declares.
*/

const rowOf = async name => (await kempoDb.select().from(schema.extension).where(eq(schema.extension.name, name)))[0] || null;

const suite = () => ({
  'it declares kempo-profiles as a dependency and a peer': async ({ pass }) => {
    const config = JSON.parse(await readFile(path.join(root, 'kempo-config.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    expect(JSON.stringify(config.dependencies) === JSON.stringify([PROFILES_EXTENSION]), `kempo-config.json requires kempo-profiles, got ${JSON.stringify(config.dependencies)}`);
    expect(pkg.peerDependencies[PROFILES_EXTENSION], 'package.json has kempo-profiles as a peer dependency');
    expect(!(PROFILES_EXTENSION in (pkg.dependencies || {})), 'and not as a dependency, so a site owns the version');
    pass('declared');
  },

  'kempo refuses to install kempo-game before kempo-profiles, and installs it after': async ({ pass }) => {
    await uninstall();
    await prepare();

    const [[, refusal]] = await installAll([GAME_EXTENSION]);
    expect(refusal?.code === 409 && refusal.msg.includes(PROFILES_EXTENSION), `installing without kempo-profiles is refused, got ${JSON.stringify(refusal)}`);
    expect(!await rowOf(GAME_EXTENSION), 'and nothing of kempo-game was installed');

    const [[, profilesError], [, gameError]] = await installAll([PROFILES_EXTENSION, GAME_EXTENSION]);
    expect(!profilesError && !gameError, `with kempo-profiles first it installs, got ${JSON.stringify([profilesError, gameError])}`);
    expect((await rowOf(GAME_EXTENSION))?.enabled === true, 'and is enabled');
    pass('install order');
  },
});

export default databaseReachable
  ? {
    ...suite(),
    'cleanup: remove everything the suite created': async ({ pass }) => {
      await uninstall();
      pass('removed');
    },
  }
  : skipped('requirements');
