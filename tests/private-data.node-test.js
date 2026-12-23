import { eq } from 'drizzle-orm';
import {
  databaseReachable, skipped, install, uninstall, makeUser, installHooks, removeHooks, hookLog,
  expect, until, FIXTURE, db, kempoGamePlayer,
} from './helpers/harness.js';
import { fakeClock, fakeRealtime } from './helpers/fakes.js';
import { ok, thrown, boot, finish, dropGuests } from './helpers/play.js';
import { applyChanges } from '../public/utils/changes.js';
import { joinByCode, leaveGame, removePlayer, getGame, listGames } from '../sdk.js';
import Manager from '../server/utils/live/Manager.js';

/*
  Private per-player data: `session.player(id).data`, saved with the game and delivered to its owner alone.

  The tests that matter most are the ones that say what a player, an observer or the channel never receives. Each of them keeps a
  record of everything someone could have been handed (the shared channel, what was sent to their connections, every snapshot they
  asked for) and checks that another player's secret is nowhere in it, while checking that their own is, so a test can never pass
  by having received nothing.
*/

const WATCHED = `${FIXTURE}:watched`;
const WATCHED_TICK = `${FIXTURE}:watched-tick`;

const input = (value, type = 'secret') => ({ type, value });
const json = value => JSON.stringify(value);

/* Everything the channel carries: what every subscriber is handed */
const onChannel = play => json(play.realtime.published.map(entry => entry.data));

/* What was sent to these connections alone */
const sentTo = (play, ...connectionIds) => play.realtime.direct.filter(entry => connectionIds.includes(entry.connectionId)).map(entry => entry.data);

/* The private patches sent to these connections, in the order they were sent */
const privatePatches = (play, ...connectionIds) => sentTo(play, ...connectionIds).filter(frame => frame.t === 'private');

/* A small seeded generator, so a failure can be reproduced */
const random = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

const suite = () => ({
  'a player\'s own data is in their snapshot and in nobody else\'s, an observer\'s included': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    for(const user of [ann, bob, cat]) await play.connect(user);

    await play.input(ann, input('ANN-SECRET'));
    await play.input(bob, input('BOB-SECRET'));

    const forAnn = await play.snapshot(ann);
    const forBob = await play.snapshot(bob);
    const forCat = await play.snapshot(cat);
    expect(forAnn.private.secret === 'ANN-SECRET' && forBob.private.secret === 'BOB-SECRET', 'each player\'s snapshot has their own data');
    expect(Number.isInteger(forAnn.pv) && forAnn.pv >= 1, `with a version of its own, got ${forAnn.pv}`);
    expect(!json(forAnn).includes('BOB-SECRET') && !json(forBob).includes('ANN-SECRET'), 'and nothing of the other player\'s, anywhere in it');
    expect(!('private' in forCat) && !('pv' in forCat), 'an observer\'s snapshot has no private document at all, not even an empty one');
    expect(!json(forCat).includes('SECRET'), 'and nothing of anyone\'s secrets');

    for(const snapshot of [forAnn, forBob, forCat]){
      expect(Object.values(snapshot.players).every(entry => !('data' in entry) && Object.keys(entry).sort().join() === 'name,online,role'), `the roster says who is there and nothing else, got ${json(snapshot.players)}`);
    }
    expect(forAnn.state.status === 'racing' && !('private' in forAnn.state), 'the shared documents are the same for everyone');
    pass('snapshots');
  },

  'what changes in a player\'s data goes to that player\'s connections only, never on the channel, as patches with a version of their own': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    await play.connect(ann, 'ann-1');
    await play.connect(ann, 'ann-2');
    await play.connect(bob, 'bob-1');
    await play.connect(cat, 'cat-1');
    play.realtime.direct.length = 0;

    for(const value of ['one', 'two', 'three']){
      await play.input(ann, input(`ANN-${value}`), 'ann-1');
      await play.settle();
    }

    for(const connection of ['ann-1', 'ann-2']){
      const frames = privatePatches(play, connection);
      expect(frames.length === 3, `${connection} is sent each change, got ${frames.length}`);
      expect(frames.map(frame => frame.pv).join() === '1,2,3', `with their own contiguous versions, got ${frames.map(frame => frame.pv)}`);
      expect(frames.every(frame => frame.game === play.game.id && frame.t === 'private' && Array.isArray(frame.changes)), 'in a frame that names the game and holds a change list');
      expect(json(applyChanges({}, frames.flatMap(frame => frame.changes))) === json({ secret: 'ANN-three' }), 'which add up to the data');
    }
    expect(sentTo(play, 'bob-1', 'cat-1').length === 0, 'another player\'s connection and an observer\'s are sent nothing');
    expect(!onChannel(play).includes('ANN-') && !play.realtime.published.some(entry => entry.data.t === 'private'), 'and nothing is published on the channel, which everyone in the game hears');
    expect(play.live.api.player(ann.id).data.secret === 'ANN-three', 'the rules read and write it through session.player(id).data');
    await finish(play);
    pass('delivery');
  },

  'writes made in one step are one private patch, and a patch needs a tick in a game that has one': async ({ pass }) => {
    const play = await boot({ type: WATCHED_TICK, count: 1 });
    const [ann] = play.users;
    await play.connect(ann, 'ann-1');
    await play.clock.advance(100);
    play.realtime.direct.length = 0;

    await Promise.all(['a', 'b', 'c', 'd', 'e'].map(key => play.input(ann, { type: 'secretKey', key, value: key.toUpperCase() })));
    expect(privatePatches(play, 'ann-1').length === 0, 'nothing is sent before the tick');
    await play.clock.advance(50);
    await play.settle();

    const frames = privatePatches(play, 'ann-1');
    expect(frames.length === 1, `five writes in a tick are one patch, got ${frames.length}`);
    expect(json(applyChanges({}, frames[0].changes)) === json({ a: 'A', b: 'B', c: 'C', d: 'D', e: 'E' }), 'carrying the final values');

    await play.clock.advance(500);
    await play.settle();
    expect(privatePatches(play, 'ann-1').length === 1, 'and an idle tick sends nothing');
    await finish(play);
    pass('batching');
  },

  'a client that applies every private patch to its snapshot ends up identical to the server, for every player': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    await play.connect(ann, 'ann-1');
    await play.connect(bob, 'bob-1');

    const next = random(7);
    const mirrors = new Map();
    for(const [user, connection] of [[ann, 'ann-1'], [bob, 'bob-1']]){
      const snapshot = await play.snapshot(user);
      mirrors.set(user.id, { connection, document: snapshot.private, pv: snapshot.pv, cursor: play.realtime.direct.length });
    }

    const take = () => {
      for(const mirror of mirrors.values()){
        for(const frame of play.realtime.direct.slice(mirror.cursor).filter(entry => entry.connectionId === mirror.connection && entry.data.t === 'private').map(entry => entry.data)){
          expect(frame.pv === mirror.pv + 1, `private versions are contiguous, saw ${frame.pv} after ${mirror.pv}`);
          mirror.pv = frame.pv;
          mirror.document = applyChanges(mirror.document, frame.changes);
        }
        mirror.cursor = play.realtime.direct.length;
      }
    };

    const values = [() => Math.floor(next() * 100), () => `text ${Math.floor(next() * 100)}`, () => [1, 2, Math.floor(next() * 9)], () => ({ nested: { n: Math.floor(next() * 9) } }), () => null, () => true];
    for(let step = 0; step < 80; step++){
      const user = next() < 0.5 ? ann : bob;
      const roll = next();
      if(roll < 0.15) await play.input(user, { type: 'clearSecret' });
      else await play.input(user, { type: 'secretKey', key: ['secret', 'hand', 'notes'][Math.floor(next() * 3)], value: values[Math.floor(next() * values.length)]() });
      if(step % 3 === 0) await play.settle();
      take();
    }
    await play.settle();
    take();

    for(const user of [ann, bob]){
      const server = await play.snapshot(user);
      take();
      const mirror = mirrors.get(user.id);
      expect(json(mirror.document) === json(server.private), `${user.name}'s data converges, mirror ${json(mirror.document)} against server ${json(server.private)}`);
      expect(mirror.pv === server.pv, `and is at the same version, ${mirror.pv} against ${server.pv}`);
    }
    await finish(play);
    pass('convergence');
  },

  'a tab that has subscribed is sent patches before presence has caught up, and one that has gone is sent nothing': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    await play.connect(ann, 'ann-1');
    await play.connect(bob, 'bob-1');

    // The hub registers a subscription before the browser is told it exists and long before the realtime:subscribed hook has run, so a
    // second tab can be asking for its snapshot while presence still does not know it
    play.realtime.subscribe(play.channel, ann.id, 'ann-new');
    await play.input(ann, input('FIRST'));
    await play.settle();
    expect(privatePatches(play, 'ann-new').length === 1, 'the tab the hub knows about is sent the patch even though presence has not heard of it');

    await play.disconnect(ann, 'ann-1');
    play.realtime.direct.length = 0;
    await play.input(ann, input('SECOND'), 'ann-new');
    await play.settle();
    expect(privatePatches(play, 'ann-1').length === 0 && privatePatches(play, 'ann-new').length === 1, 'a tab that unsubscribed is sent nothing more');
    await finish(play);
    pass('subscribed tabs');
  },

  'a reconnect and a second tab are given the current data, with the version it is at': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    await play.connect(ann, 'ann-1');
    await play.connect(bob, 'bob-1');
    await play.input(ann, input('before'));
    await play.settle();
    const first = await play.snapshot(ann);

    await play.disconnect(ann, 'ann-1');
    await play.input(ann, input('while away'), 'ann-1');
    await play.input(ann, { type: 'secretKey', key: 'more', value: 7 }, 'ann-1');
    await play.settle();

    await play.connect(ann, 'ann-2');
    const second = await play.snapshot(ann);
    expect(json(second.private) === json({ secret: 'while away', more: 7 }), `the new connection is handed what it missed, got ${json(second.private)}`);
    expect(second.pv > first.pv, 'at a later version, so a client that missed patches can tell');
    expect(!json(await play.snapshot(bob)).includes('while away'), 'and the other player is not');
    await finish(play);
    pass('reconnect');
  },

  'it is saved with the game, a change to it alone makes the game dirty, and a restart restores it to its owner only': async ({ pass }) => {
    const play = await boot({ type: WATCHED_TICK, count: 2 });
    const [ann, bob] = play.users;
    await play.connect(ann, 'ann-1');
    await play.connect(bob, 'bob-1');
    expect((await play.row()).stateVersion === 0, 'a new game has never been saved');

    await play.input(ann, input('ANN-SAVED'));
    await play.input(bob, input('BOB-SAVED'));
    await play.clock.advance(2100);
    await until(async () => (await play.row()).stateVersion === 1, 'the autosave that a change to private data alone must cause');

    const stored = await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, play.game.id));
    expect(stored.find(row => row.userId === ann.id).data.secret === 'ANN-SAVED' && stored.find(row => row.userId === bob.id).data.secret === 'BOB-SAVED', 'each player\'s data is in their own row');
    expect(!json((await play.row()).state).includes('SAVED'), 'and none of it is in the game\'s shared state');
    await finish(play);

    // The process restarts: a new session reads the saved data back
    const realtime = fakeRealtime();
    const clock = fakeClock();
    const errors = [];
    const again = new Manager({ realtime, timers: clock, now: clock.now, log: { error: message => errors.push(message) } });
    const live = ok(await again.start(play.game.id), 'starting the game again');
    const options = realtime.channels.get(live.channel);
    const sync = async (user) => {
      realtime.subscribe(live.channel, user.id, `c-${user.id}`);
      await again.connected({ channel: live.channel, userId: user.id, connectionId: `c-${user.id}` });
      return options.onMessage({ user: { id: user.id }, data: { t: 'sync' }, connectionId: `c-${user.id}` });
    };
    const forAnn = await sync(ann);
    const forBob = await sync(bob);
    expect(forAnn.private.secret === 'ANN-SAVED' && forBob.private.secret === 'BOB-SAVED', 'each owner has their data back');
    expect(!json(forAnn).includes('BOB-SAVED') && !json(forBob).includes('ANN-SAVED'), 'and only their own');
    expect(forAnn.pv === 0, 'at a fresh version: a browser that reconnects takes the snapshot, not a patch');
    await again.shutdown();
    expect(errors.length === 0, `the second session logged errors: ${errors.join(' | ')}`);
    pass('restart');
  },

  'a guest who owns a game receives their own data, by their public id, and nobody else\'s': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2, guestOwner: true });
    const [zed, bob] = play.users;
    expect(zed.id.startsWith('guest:'), 'the owner is a guest');
    await play.connect(zed, 'zed-1');
    await play.connect(bob, 'bob-1');
    play.realtime.direct.length = 0;

    await play.input(zed, input('ZED-SECRET'));
    await play.input(bob, input('BOB-SECRET'));
    await play.settle();

    expect(privatePatches(play, 'zed-1').length === 1 && json(privatePatches(play, 'zed-1')[0].changes) === json([[['secret'], 'ZED-SECRET']]), 'the guest is sent their change');
    expect(!json(sentTo(play, 'bob-1')).includes('ZED-SECRET') && !json(sentTo(play, 'zed-1')).includes('BOB-SECRET'), 'and neither is sent the other\'s');
    const forZed = await play.snapshot(zed);
    expect(forZed.you === zed.id && forZed.private.secret === 'ZED-SECRET', 'the guest\'s snapshot holds it, under their public id');
    expect(!json(forZed).includes(zed.token) && !onChannel(play).includes(zed.token), 'and the guest\'s token is nowhere');
    expect(!json(await play.snapshot(bob)).includes('ZED-SECRET'), 'the account is not given the guest\'s data');
    await finish(play);
    pass('guest');
  },

  'a player who leaves or is removed loses their data and their connections, and one who comes back starts empty': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    await play.connect(ann, 'ann-1');
    await play.connect(bob, 'bob-1');
    await play.input(bob, input('BOB-SECRET'));
    await play.settle();
    expect((await play.snapshot(bob)).private.secret === 'BOB-SECRET', 'bob has data');

    ok(await removePlayer({ gameId: play.game.id, userId: bob.id, actorId: ann.id }), 'the owner removing bob');
    await play.manager.refresh(play.game.id);
    expect(play.realtime.closed.some(entry => entry.connectionId === 'bob-1'), 'his connection is closed');
    expect((await thrown(play.snapshot(bob)))?.code === 403, 'and he can no longer ask for a snapshot');
    expect(!(await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, bob.id))).length, 'his row, and with it his data, is gone');
    expect(!json(await play.snapshot(ann)).includes('BOB-SECRET'), 'and the game no longer holds it');
    expect(play.live.api.player(bob.id) === null, 'the rules no longer find him');

    ok(await joinByCode({ code: play.game.code, userId: bob.id }), 'bob joining again with the code');
    await play.manager.refresh(play.game.id);
    await play.connect(bob, 'bob-2');
    const again = await play.snapshot(bob);
    expect(json(again.private) === '{}' && again.pv === 0, `he starts with nothing, got ${json(again)}`);

    // Leaving is the same
    await play.input(bob, input('SECOND-SECRET'), 'bob-2');
    ok(await leaveGame({ gameId: play.game.id, userId: bob.id }), 'bob leaving');
    await play.manager.refresh(play.game.id);
    expect(!json(await play.snapshot(ann)).includes('SECOND-SECRET') && play.realtime.closed.some(entry => entry.connectionId === 'bob-2'), 'his data is gone and his connection closed');
    await finish(play);
    pass('leaving');
  },

  'an observer has no data: the rules never see one as a player and cannot give them any': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    await play.connect(ann);
    await play.connect(bob);
    await play.connect(cat);

    expect(play.live.api.player(cat.id) === null, 'session.player(observer) is nothing');
    const [watching] = play.live.api.observers;
    expect(watching.id === cat.id && watching.role === 'observer' && watching.online === true && !('data' in watching) && Object.isFrozen(watching), `an observer is a frozen entry with no data, got ${json(watching)}`);
    expect(play.live.api.players.length === 2 && play.live.api.players.every(entry => entry.data), 'session.players lists the players, each with data');

    const who = (await play.input(ann, { type: 'who' })).result;
    expect(who.players.length === 2 && !who.players.includes(cat.id) && who.observers.join() === cat.id, `the rules are told apart players and observers, got ${json(who)}`);
    const rows = await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, cat.id));
    expect(rows[0].role === 'observer' && json(rows[0].data) === '{}', 'and what is saved for them is an empty document that is never written to');
    await play.input(ann, input('ANN-SECRET'));
    await play.send(ann, { t: 'save' });
    expect(json((await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.userId, cat.id)))[0].data) === '{}', 'a save leaves it alone');
    await finish(play);
    pass('observer data');
  },

  'nobody is ever handed another player\'s data: the channel, the connections, the snapshots, the hooks, the roster and the saved state': async ({ pass }) => {
    await installHooks(['game:observer_joined', 'game:observer_left', 'game:player_joined', 'game:player_left', 'game:saved', 'game:started', 'game:before_join']);
    let play;
    try {
      play = await boot({ type: WATCHED, count: 2 });
      const [ann, bob] = play.users;
      const cat = await makeUser('cat');
      const dee = await makeUser('dee');
      await play.watch(cat);
      await play.watch(dee);
      const everyone = [ann, bob, cat, dee];
      const connections = { [ann.id]: ['ann-1', 'ann-2'], [bob.id]: ['bob-1'], [cat.id]: ['cat-1'], [dee.id]: ['dee-1'] };
      for(const user of everyone) for(const connection of connections[user.id]) await play.connect(user, connection);

      const asked = { [ann.id]: [], [bob.id]: [], [cat.id]: [], [dee.id]: [] };
      const written = { [ann.id]: [], [bob.id]: [] };
      const next = random(42);
      const keys = ['secret', 'hand', 'notes', 'word'];

      const sweep = async () => {
        for(const user of everyone) asked[user.id].push(json(await play.snapshot(user)));
      };

      for(let step = 0; step < 60; step++){
        const owner = next() < 0.5 ? ann : bob;
        const token = `TOKEN-${owner.name.slice(-1)}-${step}-${Math.floor(next() * 1e6)}`;
        const roll = next();
        if(roll < 0.1) await play.input(owner, { type: 'secret', value: token });
        else if(roll < 0.2){
          await play.input(owner, { type: 'secret', value: token });
          await play.input(owner, { type: 'whisperPrivate' });
        } else await play.input(owner, { type: 'secretKey', key: keys[Math.floor(next() * keys.length)], value: { token, list: [token] } });
        written[owner.id].push(token);

        if(step % 7 === 0) await play.input(owner, { type: 'note', text: `public ${step}` });
        if(step % 11 === 0) await play.send(ann, { t: 'save' });
        if(step % 5 === 0) await play.settle();
        if(step % 9 === 0) await sweep();
      }
      await play.settle();
      await sweep();

      const heardBy = (user) => json([
        play.realtime.published.map(entry => entry.data),          // the channel: everyone is subscribed to it
        sentTo(play, ...connections[user.id]),                      // what was sent to this person's connections
        asked[user.id],                                              // every snapshot they asked for
      ]);

      for(const user of everyone){
        const heard = heardBy(user);
        for(const owner of [ann, bob]){
          const tokens = written[owner.id];
          const seen = tokens.filter(token => heard.includes(token));
          if(owner.id === user.id) expect(seen.length > 0, `${user.name} is handed some of their own data (otherwise this proves nothing), saw ${seen.length}`);
          else expect(seen.length === 0, `${user.name} was handed ${owner.name}'s data: ${seen.slice(0, 3)}`);
        }
      }

      // The other places a secret could leak to
      const everything = [...written[ann.id], ...written[bob.id]];
      const row = await play.row();
      const hooks = json(hookLog());
      const logs = play.errors.join('\n');
      const roster = json(Object.values(play.live.api.players).map(({ data, ...rest }) => rest));
      const listed = json([ok(await getGame({ gameId: play.game.id }), 'reading the game'), ok(await listGames({ userId: ann.id }), 'listing games')]);
      for(const [where, text] of [['the saved state', json(row.state)], ['a hook\'s data', hooks], ['the log', logs], ['the roster', roster], ['what the SDK returns', listed]]){
        const leaked = everything.filter(token => text.includes(token));
        expect(leaked.length === 0, `${where} holds a player's data: ${leaked.slice(0, 3)}`);
      }
      expect(hookLog().some(entry => entry.event === 'game:observer_joined') && hookLog().some(entry => entry.event === 'game:saved'), 'and the hooks did fire, so that proves something');

      // A player's own events (the whisper) went to them alone
      const whispers = play.realtime.direct.filter(entry => entry.data.t === 'event' && entry.data.name === 'whisper');
      expect(whispers.length > 0 && whispers.every(entry => connections[ann.id].includes(entry.connectionId) || connections[bob.id].includes(entry.connectionId)), 'events to one player go to players\' connections only');
      await finish(play);
    } finally {
      await removeHooks();
    }
    pass('no leaks');
  },
});

export default databaseReachable
  ? {
    'setup: install kempo-game and the test game': async ({ pass }) => {
      await install();
      pass('installed');
    },
    ...suite(),
    'cleanup: remove everything the suite created': async ({ pass }) => {
      await dropGuests();
      await uninstall();
      pass('removed');
    },
  }
  : skipped('private data');
