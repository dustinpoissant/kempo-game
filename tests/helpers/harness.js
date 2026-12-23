import { cp, rm, symlink, lstat, mkdir, writeFile } from 'fs/promises';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import { sql, eq, like } from 'drizzle-orm';
import {
  db, schema, installExtension, uninstallExtension, createUser, addUserToGroup, createHook, clearHandlerCache, setSetting, declaredValue,
} from 'kempo/server/sdk.js';
import { kempoGame, kempoGamePlayer } from '../../server/db/schema.js';
import { seedDatabase } from './db.js';
import { invalidateScopeCache } from 'kempo/server/utils/extensions/scopeCache.js';
import { clearModuleCache } from '../../server/utils/types/types.js';
import getManager from '../../server/utils/live/getManager.js';

/*
  What every suite that needs a real kempo needs: kempo-profiles (which kempo-game requires, so it goes in first), kempo-game and a
  test game installed the way a site installs an extension (through kempo's own installExtension, so the declared permissions, groups,
  settings, hooks and tables are the ones a real install would create), and some users.

  It refuses to run against a database whose name does not end in `_test`. These helpers delete every
  game and every test user, and the memory of the repos this lives beside includes a suite emptying a
  real demo database because nothing stopped it.
*/

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const GAME_EXTENSION = 'kempo-game';
export const PROFILES_EXTENSION = 'kempo-profiles';
export const FIXTURE = 'kempo-game-test-click-race';
export const PASSWORD = 'GameTest123!';

const nodeModules = path.join(root, 'node_modules');
const fixtureTarget = path.join(nodeModules, FIXTURE);
const selfLink = path.join(nodeModules, GAME_EXTENSION);
const profilesLink = path.join(nodeModules, PROFILES_EXTENSION);

const databaseName = (process.env.DATABASE_URL || '').split('/').pop().split('?')[0];

/*
  The unit tier (KEMPO_DB=pglite) is an in-memory database and always a throwaway. Otherwise the
  database must be one whose name ends in _test, since these suites delete every game and test user.
*/
const inMemory = process.env.KEMPO_DB === 'pglite';

export const databaseReachable = (inMemory || /_test$/.test(databaseName))
  && await db.execute(sql`select 1`).then(() => true).catch(() => false);

if(!databaseReachable && process.env.KEMPO_TEST_TIER === 'integration'){
  throw new Error('The integration tier needs DATABASE_URL pointing at a throwaway Postgres named *_test with the schema applied (npx drizzle-kit push --force).');
}

export const skipReason = () => (
  /_test$/.test(databaseName)
    ? 'no reachable database, set DATABASE_URL to a Postgres with kempo\'s and this extension\'s schema applied (npx drizzle-kit push)'
    : `DATABASE_URL must name a database ending in _test (got "${databaseName}"): these suites delete every game and every test user`
);

export const skipped = name => ({
  [`${name} (SKIPPED)`]: async ({ pass }) => pass(`skipped: ${skipReason()}`),
});

const exists = async target => lstat(target).then(() => true).catch(() => false);

/*
  The extension has to live at node_modules/kempo-game for kempo to find its hooks and its public
  routes, as it does on a site. In this repo that is a link back to the checkout.
*/
const link = async () => {
  if(await exists(selfLink)) await rm(selfLink, { recursive: true, force: true });
  await symlink(root, selfLink, 'junction');
};

/*
  kempo-profiles is a dependency, so it has to resolve from here the way it does on a site: as a package in node_modules, which
  `npm run link:local` (a link to ../kempo-profiles) or CI's `npm install kempo-profiles@latest` provides. The games code imports
  it, so it has to be there when a test file loads, before any install; it is therefore never removed, only made if it is missing.
*/
const linkProfiles = async () => {
  if(await exists(profilesLink)) return;
  await symlink(path.resolve(root, '..', 'kempo-profiles'), profilesLink, 'junction');
};

/*
  kempo-profiles' settings, as the administrator changes them, and put back afterwards.
*/
const changedProfileSettings = new Set();

export const setProfilesConfig = async (name, value) => {
  const type = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string';
  changedProfileSettings.add(name);
  await setSetting(PROFILES_EXTENSION, name, String(value), type, false, null);
};

export const resetProfilesConfig = async () => {
  const config = createRequire(import.meta.url)(path.join(profilesLink, 'kempo-config.json'));
  for(const name of changedProfileSettings){
    const declared = config.settings.find(setting => setting.name === name);
    await setSetting(PROFILES_EXTENSION, name, declaredValue(declared.value, declared.type), declared.type, false, declared.description);
  }
  changedProfileSettings.clear();
};

export const purgeData = async () => {
  await getManager().shutdown().catch(() => {});
  await db.delete(kempoGamePlayer).catch(() => {});
  await db.delete(kempoGame).catch(() => {});
  for(const table of ['kempoProfileAvatar', 'kempoProfileUsernameHold', 'kempoProfile']){
    await db.execute(sql.raw(`DELETE FROM "${table}"`)).catch(() => {});
  }
  await resetProfilesConfig().catch(() => {});

  const users = await db.select().from(schema.user).where(like(schema.user.email, 'game-test-%@test.local'));
  for(const row of users){
    await db.delete(schema.session).where(eq(schema.session.userId, row.id)).catch(() => {});
    await db.delete(schema.userGroup).where(eq(schema.userGroup.userId, row.id)).catch(() => {});
    await db.delete(schema.user).where(eq(schema.user.id, row.id)).catch(() => {});
  }
};

export const uninstall = async () => {
  await purgeData();
  // What depends on something goes before it
  for(const name of [FIXTURE, GAME_EXTENSION, PROFILES_EXTENSION]){
    await uninstallExtension({ name, purgeData: true }).catch(() => {});
  }
  await rm(fixtureTarget, { recursive: true, force: true }).catch(() => {});
  await rm(selfLink, { recursive: true, force: true }).catch(() => {});
  clearHandlerCache();
  clearModuleCache();
  invalidateScopeCache();
};

/*
  Everything an install needs that is not an install: kempo's own groups, and the extensions and the test game on disk where kempo
  looks for them.
*/
export const prepare = async () => {
  // kempo's own groups and permissions (system:Users and the rest). Every permission check reads them,
  // and a check without them is a 500. Idempotent.
  await seedDatabase();
  await mkdir(nodeModules, { recursive: true });
  await linkProfiles();
  await link();
  await cp(path.join(root, 'tests', 'fixtures', 'click-race'), fixtureTarget, { recursive: true });
};

/* Installs these, in this order, the way a site does, and says what kempo answered for each: [[name, error], ...] */
export const installAll = async (names) => {
  const answers = [];
  for(const name of names) answers.push([name, (await installExtension({ name }))[0]]);
  clearModuleCache();
  invalidateScopeCache();
  return answers;
};

export const install = async () => {
  await uninstall();
  await prepare();

  // kempo-profiles first: kempo refuses kempo-game until it is installed and enabled
  for(const [name, error] of await installAll([PROFILES_EXTENSION, GAME_EXTENSION, FIXTURE])){
    if(error) throw new Error(`could not install ${name}: ${error.msg}`);
  }
};

/*
  Users who can play. `label` keeps them recognisable and unique per suite.
*/
let counter = 0;

export const makeUser = async (label, { player = true } = {}) => {
  const email = `game-test-${label}-${Date.now()}-${++counter}@test.local`;
  const [error, created] = await createUser({ name: `Tester ${label}`, email, password: PASSWORD, emailVerified: true });
  if(error) throw new Error(`could not create ${label}: ${error.msg}`);

  const id = created.user?.id || created.id;
  if(player){
    const [groupError] = await addUserToGroup(id, 'kempo-game:player');
    if(groupError) throw new Error(`could not add ${label} to the player group: ${groupError.msg}`);
  }
  return { id, email, password: PASSWORD, name: `Tester ${label}` };
};

export const makeAdmin = async (label) => {
  const admin = await makeUser(label, { player: false });
  const [error] = await addUserToGroup(admin.id, 'kempo-game:administrator');
  if(error) throw new Error(`could not add ${label} to the administrator group: ${error.msg}`);
  return admin;
};

/*
  Real hooks, through kempo's hook system: a row in the hook table naming a handler file, exactly as an
  extension that reacts to games would register one. Each handler records what it was given, so a test
  sees what such an extension would receive. `refuse` makes a guard hook refuse one user with a
  { code, msg } (as a hook should), and `explode` makes it throw something it should not have.
*/
const HOOK_LOG = Symbol.for('kempo.game.test.hooks');
const HOOK_OWNER = 'kempo-game-test-hooks';
const hookDir = path.join(root, 'tests', '.tmp-hooks');

export const hookLog = () => globalThis[HOOK_LOG] || [];

export const removeHooks = async () => {
  await db.delete(schema.hook).where(eq(schema.hook.owner, HOOK_OWNER)).catch(() => {});
  clearHandlerCache();
  delete globalThis[HOOK_LOG];
  await rm(hookDir, { recursive: true, force: true }).catch(() => {});
};

/*
  A file is imported once and kept, so a handler rewritten at the same path would still run its old
  code. Each install writes to a fresh path.
*/
let hookRound = 0;

export const installHooks = async (events, { refuse, explode } = {}) => {
  await removeHooks();
  await mkdir(hookDir, { recursive: true });
  globalThis[HOOK_LOG] = [];
  hookRound++;

  for(const event of events){
    const file = path.join(hookDir, `${hookRound}-${event.replace(/[^a-z_]/g, '-')}.js`);
    const lines = [];
    if(refuse) lines.push(`if([data.userId, data.gameId, data.actorId].includes(${JSON.stringify(refuse)})) throw { code: 451, msg: 'Not today' };`);
    if(explode) lines.push(`if(data.userId === ${JSON.stringify(explode)}) throw new Error('secret internal detail');`);
    lines.push(`(globalThis[Symbol.for('kempo.game.test.hooks')] ||= []).push({ event: ${JSON.stringify(event)}, ...data });`);
    await writeFile(file, ['export default async (data) => {', ...lines.map(line => '  ' + line), '};', ''].join(String.fromCharCode(10)));

    const [error] = await createHook({ owner: HOOK_OWNER, event, callback: file });
    if(error) throw new Error(`could not create the ${event} hook: ${error.msg}`);
  }
};

export const expect = (condition, message) => {
  if(!condition) throw new Error(message);
};

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export const until = async (condition, description, timeout = 4000) => {
  const deadline = Date.now() + timeout;
  while(Date.now() < deadline){
    if(await condition()) return;
    await wait(10);
  }
  throw new Error(`timed out waiting for ${description}`);
};

export { db, kempoGame, kempoGamePlayer };
