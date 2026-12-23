import { eq } from 'drizzle-orm';
import { createGuest, deleteGuest, mergeGuest, createSession, guestPublicId, db as kempoDb, schema } from 'kempo/server/sdk.js';
import { updateProfile } from 'kempo-profiles/sdk';
import {
  databaseReachable, skipped, install, uninstall, purgeData, makeUser, setProfilesConfig, expect, FIXTURE, db, kempoGamePlayer,
} from './helpers/harness.js';
import { fakeClock, fakeRealtime } from './helpers/fakes.js';
import { createGame, getGame, invitePlayer, acceptInvite, joinByCode } from '../sdk.js';
import Manager from '../server/utils/live/Manager.js';
import whoAmI from '../public/api/me/GET.js';

/*
  How a player is named. kempo-game keeps no names of its own: every one comes from kempo-profiles, which is installed here the
  way a site installs it, so the display names, the account-name fallback and the guest names are kempo-profiles' real answers.
*/

const TURNS = `${FIXTURE}:turns`;
const CROWD = `${FIXTURE}:crowd`;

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

const rosterOf = async gameId => Object.fromEntries(ok(await getGame({ gameId }), 'reading').players.map(player => [player.userId, player.name]));

/* The route behind GET /game/api/me, called with the request fields kempo gives it */
const ask = async (request) => {
  const response = { code: 200, body: undefined };
  response.status = (code) => { response.code = code; return response; };
  response.json = (body) => { response.body = body; return response; };
  await whoAmI({ cookies: {}, ...request }, response);
  return response;
};

const KEY = Symbol.for('kempo.game.manager');

const suite = () => ({
  'a player is called by their display name, then their account name, and a guest by a numbered guest': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const zed = await newGuest();
    const { game } = ok(await createGame({ ownerId: ann.id, type: CROWD, name: 'Names' }), 'a game');
    ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob joining');
    ok(await joinByCode({ code: game.code, userId: zed.id, guestSessionId: zed.token }), 'a guest joining');

    let names = await rosterOf(game.id);
    expect(names[ann.id] === ann.name && names[bob.id] === bob.name, `with no display name a user is called by their account's name, got ${JSON.stringify(names)}`);
    expect(/^Guest [0-9A-F]{4}$/.test(names[zed.id]), `a guest with no display name is a numbered guest, got "${names[zed.id]}"`);

    // Names are not unique: two players may choose the same one
    ok(await updateProfile({ personId: ann.id, displayName: '  Sam  ' }), 'ann choosing');
    ok(await updateProfile({ personId: bob.id, displayName: 'Sam' }), 'bob choosing the same');
    ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: 'Zed' }), 'the guest choosing');
    names = await rosterOf(game.id);
    expect(names[ann.id] === 'Sam' && names[bob.id] === 'Sam' && names[zed.id] === 'Zed', `the display names show, and may match, got ${JSON.stringify(names)}`);

    // Clearing one goes back to the account's name
    ok(await updateProfile({ personId: ann.id, displayName: '' }), 'ann clearing hers');
    expect((await rosterOf(game.id))[ann.id] === ann.name, 'a cleared display name is the account name again');

    // When the site turns guest names off, a guest is a numbered guest again
    await setProfilesConfig('guest_display_names', false);
    expect(/^Guest [0-9A-F]{4}$/.test((await rosterOf(game.id))[zed.id]), 'with guest display names off a guest is a numbered guest');
    await setProfilesConfig('guest_display_names', true);
    expect((await rosterOf(game.id))[zed.id] === 'Zed', 'and turning them on brings it back');

    // A person kempo-profiles does not know (an account deleted from under the game) is named, and nothing else leaks
    const gone = await makeUser('gone');
    ok(await joinByCode({ code: game.code, userId: gone.id }), 'a third player');
    await kempoDb.delete(schema.userGroup).where(eq(schema.userGroup.userId, gone.id));
    await kempoDb.delete(schema.user).where(eq(schema.user.id, gone.id));
    const afterDelete = await rosterOf(game.id);
    expect(afterDelete[gone.id] === 'Someone', `a player nobody knows is "Someone", got "${afterDelete[gone.id]}"`);
    pass('names');
  },

  'a guest\'s display name comes with them when they log in, unless the account has one of its own': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const zed = await newGuest();
    const { game } = ok(await createGame({ ownerId: ann.id, type: CROWD, name: 'Merge' }), 'a game');
    ok(await joinByCode({ code: game.code, userId: zed.id, guestSessionId: zed.token }), 'the guest joining');
    ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: 'Zed' }), 'the guest choosing');

    ok(await mergeGuest({ guestSessionId: zed.token, userId: bob.id }), 'merging into bob, who has no display name');
    expect((await rosterOf(game.id))[bob.id] === 'Zed', 'bob takes the guest\'s');

    const carl = await makeUser('carl');
    ok(await updateProfile({ personId: carl.id, displayName: 'Carl' }), 'carl choosing');
    const yan = await newGuest();
    ok(await joinByCode({ code: game.code, userId: yan.id, guestSessionId: yan.token }), 'another guest joining');
    ok(await updateProfile({ personId: yan.id, guestSessionId: yan.token, displayName: 'Yan' }), 'who chooses');
    ok(await mergeGuest({ guestSessionId: yan.token, userId: carl.id }), 'merging into carl');
    expect((await rosterOf(game.id))[carl.id] === 'Carl', 'carl keeps his own');

    // An idle guest being deleted leaves nothing of ours behind, and nothing named
    const ian = await newGuest();
    ok(await joinByCode({ code: game.code, userId: ian.id, guestSessionId: ian.token }), 'a guest joining');
    ok(await deleteGuest({ token: ian.token }), 'deleting the guest');
    expect(!(await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, ian.id))).length, 'their place is gone');
    expect(!(ian.id in await rosterOf(game.id)), 'and so is their name in the roster');
    pass('merge');
  },

  'a display name changed in kempo-profiles reaches a running game, and only a display name does': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const zed = await newGuest();
    const { game } = ok(await createGame({ ownerId: ann.id, type: TURNS, name: 'Live' }), 'a game');
    ok(await invitePlayer({ gameId: game.id, userId: bob.id, invitedBy: ann.id }), 'inviting bob');
    ok(await acceptInvite({ gameId: game.id, userId: bob.id }), 'bob accepting');
    ok(await joinByCode({ code: game.code, userId: zed.id, guestSessionId: zed.token }), 'a guest joining');
    // Not running, with bob in it too: nothing to refresh, and nothing may fail
    const { game: asleep } = ok(await createGame({ ownerId: ann.id, type: TURNS, name: 'Asleep' }), 'a second game');
    ok(await joinByCode({ code: asleep.code, userId: bob.id }), 'bob joining it');

    // The hook finds the running games through the process's manager, so this test's manager (with a clock and a realtime layer
    // it controls) is the one the hook sees
    const previous = globalThis[KEY];
    const clock = fakeClock();
    const realtime = fakeRealtime();
    const errors = [];
    const manager = new Manager({ realtime, timers: clock, now: clock.now, log: { error: message => errors.push(message) } });
    globalThis[KEY] = manager;
    const refreshed = [];
    const refresh = manager.refresh;
    manager.refresh = (gameId) => { refreshed.push(gameId); return refresh(gameId); };

    try {
      const live = ok(await manager.start(game.id), 'starting the game');
      const sync = user => realtime.channels.get(live.channel).onMessage({ user: { id: user.id, name: user.name }, data: { t: 'sync' }, connectionId: `c-${user.id}` });
      const names = async () => Object.fromEntries(Object.entries((await sync(ann)).players).map(([id, player]) => [id, player.name]));

      expect((await names())[bob.id] === bob.name, 'to start with, bob is called by his account\'s name');

      ok(await updateProfile({ personId: bob.id, displayName: 'Bobby' }), 'bob changing his display name');
      expect((await names())[bob.id] === 'Bobby', 'the running game shows the new display name at once');
      expect(refreshed.includes(game.id) && refreshed.includes(asleep.id), 'every game he is in was asked to refresh, running or not');

      ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: 'Zed' }), 'the guest choosing a display name');
      expect((await names())[zed.id] === 'Zed', 'a guest\'s display name reaches it too');

      ok(await updateProfile({ personId: bob.id, displayName: null }), 'bob clearing it');
      expect((await names())[bob.id] === bob.name, 'clearing it shows the account name');

      // A change that is not to the display name leaves the games alone
      refreshed.length = 0;
      ok(await updateProfile({ personId: bob.id, bio: 'Hello' }), 'bob changing his bio');
      expect(!refreshed.length, `a bio change does not refresh any game, got ${refreshed}`);

      expect(errors.length === 0, `the manager logged errors: ${errors.join(' | ')}`);
    } finally {
      await manager.shutdown();
      if(previous) globalThis[KEY] = previous;
      else delete globalThis[KEY];
    }
    pass('live names');
  },

  'GET /game/api/me gives the display name, the username and the picture, and never an email or a token': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const zed = await newGuest();
    const [, session] = await createSession(ann.id);

    let answer = await ask({ cookies: { session_token: session.sessionToken } });
    expect(answer.code === 200 && Object.keys(answer.body).sort().join() === 'avatarUrl,canPlay,guest,id,name,username', `an account is told who it is, got ${JSON.stringify(answer.body)}`);
    expect(answer.body.id === ann.id && answer.body.name === ann.name && answer.body.guest === false && answer.body.canPlay === true, 'by id and account name, and may play');
    expect(/^user\d+$/.test(answer.body.username) && /^\/profile\/api\/avatars\//.test(answer.body.avatarUrl), 'with the username and picture kempo-profiles gave it');

    ok(await updateProfile({ personId: ann.id, displayName: 'Annie' }), 'ann choosing a display name');
    answer = await ask({ cookies: { session_token: session.sessionToken } });
    expect(answer.body.name === 'Annie', 'the name is the display name');
    expect(!JSON.stringify(answer.body).includes(ann.email), 'and there is no email');

    answer = await ask({ guest: { token: zed.token } });
    expect(answer.code === 200 && answer.body.guest === true && answer.body.id === zed.id && answer.body.username === null, `a guest has no username, got ${JSON.stringify(answer.body)}`);
    expect(/^Guest [0-9A-F]{4}$/.test(answer.body.name) && !JSON.stringify(answer.body).includes(zed.token), 'is a numbered guest, and their token is not in the answer');
    ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: 'Zed' }), 'the guest choosing');
    expect((await ask({ guest: { token: zed.token } })).body.name === 'Zed', 'and then is called what they chose');

    expect((await ask({})).code === 401, 'nobody is told nothing');
    pass('me');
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
      for(const token of tokens.splice(0)) await kempoDb.delete(schema.guestSession).where(eq(schema.guestSession.token, token)).catch(() => {});
      await uninstall();
      pass('removed');
    },
  }
  : skipped('names');
