import { eq } from 'drizzle-orm';
import { createGuest, guestPublicId, db as kempoDb, schema } from 'kempo/server/sdk.js';
import { joinByCode } from '../../sdk.js';
import { makeUser, purgeData, expect, wait, db, kempoGame, FIXTURE } from './harness.js';
import { fakeClock, fakeRealtime } from './fakes.js';
import { createGame, invitePlayer, acceptInvite } from '../../sdk.js';
import Manager from '../../server/utils/live/Manager.js';

/*
  A running game for a test: a real database, a real Manager and rules, with the clock and the realtime layer replaced so the game can be
  driven through half a minute of autosaves in a moment and everything it publishes, sends and closes can be read back.

  Each test builds a game, starts it on its own Manager (the way the first player to join does) and then plays it by calling what a
  connection would call: the channel's `authorize` and `onMessage`, and the hooks core fires when a connection subscribes or goes away.
*/

const RACE = `${FIXTURE}:click-race`;

/*
  A guest, a visitor with no account: their id is the public hash of their token, and it is that id the rules and the channel know them by.
  The token never leaves the server. `dropGuests` removes the ones a suite made.
*/
const tokens = [];
export const makeGuest = async () => {
  const [error, created] = await createGuest();
  expect(!error, 'could not start a guest');
  tokens.push(created.token);
  return { id: guestPublicId(created.token), token: created.token, name: 'Guest', guest: true };
};
export const dropGuests = async () => {
  for(const token of tokens.splice(0)) await kempoDb.delete(schema.guestSession).where(eq(schema.guestSession.token, token)).catch(() => {});
};

export const ok = ([error, data], what) => {
  expect(error === null, `${what} should succeed, got ${JSON.stringify(error)}`);
  return data;
};

export const rows = async (gameId) => (await db.select().from(kempoGame).where(eq(kempoGame.id, gameId)))[0];

export const thrown = async (promise) => {
  try {
    await promise;
    return null;
  } catch(error) {
    return error;
  }
};

/*
  Builds a game with `count` players who have all accepted, starts it, and hands back what a test needs.
*/
export const boot = async ({ type = RACE, count = 2, settings, extra = {}, guestOwner = false } = {}) => {
  await purgeData();
  const clock = fakeClock();
  const realtime = fakeRealtime();
  const errors = [];
  const manager = new Manager({ realtime, timers: clock, now: clock.now, log: { error: message => errors.push(message) }, ...extra });

  const users = [];
  for(let i = 0; i < count; i++) users.push(i === 0 && guestOwner ? await makeGuest() : await makeUser(`p${i}`));
  const { game } = ok(await createGame({ ownerId: users[0].id, guestSessionId: users[0].token, type, name: 'Test game', settings }), 'creating the game');
  for(const user of users.slice(1)){
    ok(await invitePlayer({ gameId: game.id, userId: user.id, invitedBy: users[0].id }), 'inviting');
    ok(await acceptInvite({ gameId: game.id, userId: user.id }), 'accepting');
  }

  const live = ok(await manager.start(game.id), 'starting the game');
  const channel = live.channel;
  const options = () => realtime.channels.get(channel);

  const play = {
    manager, clock, realtime, errors, users, game, live, channel,
    connect: async (user, connectionId = `c-${user.id}`) => {
      // What core does: authorize on subscribe, then tell hooks the subscription was granted
      const allowed = await options().authorize({ user: { id: user.id }, channel });
      expect(allowed === true, `${user.name} should be allowed to subscribe`);
      realtime.subscribe(channel, user.id, connectionId);
      await manager.connected({ channel, userId: user.id, connectionId });
      return connectionId;
    },
    disconnect: (user, connectionId = `c-${user.id}`) => {
      realtime.unsubscribe(channel, connectionId);
      return manager.disconnected({ channel, userId: user.id, connectionId });
    },
    send: (user, data, connectionId = `c-${user.id}`) => options().onMessage({ user: { id: user.id, name: user.name }, data, connectionId }),
    click: (user, times = 1) => Promise.all(Array.from({ length: times }, () => play.send(user, { t: 'input', input: { type: 'click' } }))),
    snapshot: user => play.send(user, { t: 'sync' }),
    // Someone joins to watch, as the route does, and the running game is told to read its players again
    watch: async (user, code = game.code) => {
      const result = ok(await joinByCode({ code, userId: user.id, guestSessionId: user.token, observe: true }), `${user.name} joining to watch`);
      await manager.refresh(game.id);
      return result;
    },
    input: (user, input, connectionId) => play.send(user, { t: 'input', input }, connectionId),
    patches: () => realtime.patches(channel),
    row: () => rows(game.id),
    settle: async () => { await wait(20); },
  };
  return play;
};

export const finish = async (play) => {
  await play.manager.shutdown();
  expect(play.errors.length === 0, `the manager logged errors: ${play.errors.join(' | ')}`);
};

