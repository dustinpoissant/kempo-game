import { eq } from 'drizzle-orm';
import { createSession, mergeGuest, deleteGuest, db as kempoDb, schema } from 'kempo/server/sdk.js';
import { invalidateScopeCache } from 'kempo/server/utils/extensions/scopeCache.js';
import {
  databaseReachable, skipped, install, uninstall, purgeData, makeUser, installHooks, removeHooks, hookLog,
  expect, until, FIXTURE, db, kempoGame, kempoGamePlayer,
} from './helpers/harness.js';
import { ok, thrown, boot, finish, makeGuest, dropGuests } from './helpers/play.js';
import {
  createGame, listGames, listTypes, getType, invitePlayer, acceptInvite, declineInvite, removePlayer, leaveGame, transferOwnership,
  joinByCode, joinGame,
} from '../sdk.js';
import { clearModuleCache } from '../server/utils/types/types.js';
import { joinLink, qrSvg } from '../server/utils/games/qr.js';
import joinRoute from '../public/api/join/POST.js';
import qrRoute from '../public/api/games/[id]/qr/GET.js';
import typesRoute from '../public/api/types/GET.js';
import saveRoute from '../public/api/games/[id]/save/POST.js';

/*
  Observers: people who joined to watch. They are in the game's roster and hear everything shared, but take no seat, hold no private
  data and cannot send input. The rules about seats, fullness, invitations and codes are tested again here with observers present, since
  that is where they would quietly break.
*/

const RACE = `${FIXTURE}:click-race`;
const TURNS = `${FIXTURE}:turns`;
const WATCHED = `${FIXTURE}:watched`;
const WATCHED_TICK = `${FIXTURE}:watched-tick`;

const refused = ([error, data], code, what, pattern) => {
  expect(error?.code === code && data === null, `${what} should be refused with ${code}, got ${JSON.stringify([error, data])}`);
  if(pattern) expect(pattern.test(error.msg), `${what} should say ${pattern}, got "${error.msg}"`);
  return error;
};

const json = value => JSON.stringify(value);
const rowsOf = gameId => db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, gameId));
const gameRow = async gameId => (await db.select().from(kempoGame).where(eq(kempoGame.id, gameId)))[0];
const roleOf = async (gameId, userId) => (await rowsOf(gameId)).find(row => row.userId === userId)?.role;

/*
  Adds game types to the test extension the way its kempo-config.json would, for the length of one test, so a declaration the fixture does
  not have can be tried. Restored afterwards.
*/
const withTypes = async (types, body) => {
  const [row] = await kempoDb.select().from(schema.extension).where(eq(schema.extension.name, FIXTURE));
  const original = row.kempo;
  const declare = async (config) => {
    await kempoDb.update(schema.extension).set({ kempo: config }).where(eq(schema.extension.name, FIXTURE));
    invalidateScopeCache();
    clearModuleCache();
  };
  await declare({ ...original, game: { ...original.game, types: [...original.game.types, ...types] } });
  try {
    return await body();
  } finally {
    await declare(original);
  }
};

/* What a route handler is asked and what it answers, without a server */
const call = async (handler, { user, guest, params = {}, query = {}, body = {}, headers = {} } = {}) => {
  let token;
  if(user){
    const [, created] = await createSession(user.id);
    token = created.sessionToken;
  }
  const response = {
    code: 200, body: undefined, headers: {},
    status(code){ this.code = code; return this; },
    json(data){ this.body = data; return this; },
    send(data){ this.body = data; return this; },
    setHeader(name, value){ this.headers[name] = value; },
  };
  await handler({ cookies: token ? { session_token: token } : {}, guest: guest ? { token: guest.token } : undefined, params, query, body, headers: { host: 'games.test', 'x-forwarded-proto': 'https', ...headers } }, response);
  return response;
};

const counts = () => globalThis[Symbol.for('kempo.game.test.rules')] || {};

const suite = () => ({
  'a type says how many observers it allows and where they go; none by default, and a bad declaration is left out': async ({ pass }) => {
    const watched = await getType(WATCHED);
    expect(watched.maxObservers === 2 && watched.watchUrl === '/watched/board?code={code}' && watched.joinUrl === '/watched/?code={code}', `the options are read as declared, got ${json(watched)}`);
    const race = await getType(RACE);
    expect(race.maxObservers === 0 && race.watchUrl === null, 'a type that says nothing allows no observers and has no watch page');

    const base = { module: './game.js', minPlayers: 1, maxPlayers: 2 };
    await withTypes([
      { ...base, name: 'obs-ok', maxObservers: 200, watchUrl: '/x/?code={code}' },
      { ...base, name: 'obs-negative', maxObservers: -1 },
      { ...base, name: 'obs-fraction', maxObservers: 1.5 },
      { ...base, name: 'obs-text', maxObservers: 'many' },
      { ...base, name: 'obs-huge', maxObservers: 201 },
      { ...base, name: 'watch-no-code', maxObservers: 1, watchUrl: '/x/' },
      { ...base, name: 'watch-absolute', maxObservers: 1, watchUrl: 'https://elsewhere.test/{code}' },
      { ...base, name: 'watch-number', maxObservers: 1, watchUrl: 7 },
    ], async () => {
      const ids = (await listTypes()).map(type => type.name);
      expect(ids.includes('obs-ok'), 'a valid declaration is kept');
      for(const name of ['obs-negative', 'obs-fraction', 'obs-text', 'obs-huge', 'watch-no-code', 'watch-absolute', 'watch-number']){
        expect(!ids.includes(name), `${name} cannot be honoured, so it is left out rather than half-working`);
      }
    });
    expect(!(await listTypes()).some(type => type.name === 'obs-ok'), 'and the test left the declarations as it found them');
    pass('declarations');
  },

  'anyone with the code can join to watch, with no seat taken, so a full game can be watched and a watched game is never full': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const dee = await makeUser('dee');
    const eve = await makeUser('eve');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Watched' }), 'creating');

    const first = ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat joining to watch');
    expect(first.joined === true && first.player.role === 'observer' && first.player.status === 'joined' && first.game.id === game.id, `an observer is a joined place with the role observer, got ${json(first)}`);
    expect((await rowsOf(game.id)).find(row => row.userId === cat.id).role === 'observer', 'saved as such');
    ok(await joinByCode({ code: game.code, userId: dee.id, observe: true }), 'dee joining to watch');

    // Two observers and one player: nothing is full, and the one empty seat is still there
    const seen = ok(await listGames({ userId: ann.id }), 'listing').games.find(entry => entry.id === game.id);
    expect(seen.playerCount === 1 && seen.seatsTaken === 1 && seen.observerCount === 2, `observers are not players and hold no seat, got ${json(seen)}`);
    ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob taking the second seat with the code');
    refused(await joinByCode({ code: game.code, userId: eve.id }), 409, 'a third player', /full/);
    const afterwards = ok(await listGames({ userId: ann.id }), 'listing').games.find(entry => entry.id === game.id);
    expect(afterwards.playerCount === 2 && afterwards.seatsTaken === 2 && afterwards.observerCount === 2, 'two players and two observers');

    // The observers' limit is its own
    refused(await joinByCode({ code: game.code, userId: eve.id, observe: true }), 409, 'a third observer', /enough observers/);
    expect(!(await rowsOf(game.id)).some(row => row.userId === eve.id), 'who is not left half in');

    // A full game, as far as players go, can still be watched, and a place is found again
    const again = ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat joining again');
    expect(again.joined === false && again.player.role === 'observer', 'joining again changes nothing');
    expect((await rowsOf(game.id)).filter(row => row.userId === cat.id).length === 1, 'and adds no second row');

    // Leaving gives the place to someone else, and does not give anyone a seat
    ok(await leaveGame({ gameId: game.id, userId: cat.id }), 'cat leaving');
    ok(await joinByCode({ code: game.code, userId: eve.id, observe: true }), 'eve taking the place');
    refused(await joinByCode({ code: game.code, userId: cat.id }), 409, 'cat joining to play a full game');
    pass('seats');
  },

  'a player who observes, and an observer who plays, keep what they are until they leave': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Roles' }), 'creating');
    ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob joining as a player');
    ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat joining to watch');

    for(const user of [ann, bob]){
      const result = ok(await joinByCode({ code: game.code, userId: user.id, observe: true }), 'a player asking to watch');
      expect(result.joined === false && result.player.role !== 'observer', `a player asking to watch gets their own place back, got ${json(result.player)}`);
      expect(await roleOf(game.id, user.id) !== 'observer', 'and is not turned into an observer');
    }
    refused(await joinByCode({ code: game.code, userId: cat.id }), 409, 'a watcher asking to play', /watching this game/);
    expect(await roleOf(game.id, cat.id) === 'observer', 'who stays a watcher, taking no seat');

    ok(await leaveGame({ gameId: game.id, userId: bob.id }), 'bob leaving');
    ok(await leaveGame({ gameId: game.id, userId: cat.id }), 'cat leaving');
    const joined = ok(await joinByCode({ code: game.code, userId: cat.id }), 'cat joining to play now');
    expect(joined.joined === true && joined.player.role === 'player', 'having left, they may join as the other');

    // Only the real flag counts
    const dee = await makeUser('dee');
    const { game: other } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Strict' }), 'creating');
    expect(ok(await joinByCode({ code: other.code, userId: dee.id, observe: 'true' }), 'a string that is not true').player.role === 'player', 'anything but true means to play');
    pass('roles');
  },

  'a type that allows no observers refuses them, and observers do not break invitations, ownership or the last seat': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const dee = await makeUser('dee');

    const { game: race } = ok(await createGame({ ownerId: ann.id, type: RACE, name: 'No watching' }), 'creating');
    refused(await joinByCode({ code: race.code, userId: cat.id, observe: true }), 409, 'an observer of a game that allows none', /does not allow observers/);
    expect(!(await rowsOf(race.id)).some(row => row.userId === cat.id), 'who is not left half in');

    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Invites' }), 'creating');
    ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching');
    ok(await joinByCode({ code: game.code, userId: dee.id, observe: true }), 'dee watching');

    // An observer cannot be invited, accepted into a seat or handed the game
    refused(await invitePlayer({ gameId: game.id, userId: cat.id, invitedBy: ann.id }), 409, 'inviting an observer', /watching/);
    refused(await transferOwnership({ gameId: game.id, toUserId: cat.id, actorId: ann.id }), 409, 'handing the game to an observer', /player who has joined/);
    expect(ok(await acceptInvite({ gameId: game.id, userId: cat.id }), 'accepting').player.role === 'observer', 'accepting an invitation that was never sent changes nothing about an observer');

    // The invitation counts seats, not people: two observers leave room to invite the second player
    ok(await invitePlayer({ gameId: game.id, userId: bob.id, invitedBy: ann.id }), 'inviting bob with two observers present');
    const listed = ok(await listGames({ userId: ann.id }), 'listing').games.find(entry => entry.id === game.id);
    expect(listed.seatsTaken === 2 && listed.playerCount === 1 && listed.observerCount === 2, `an invitation holds a seat and observers do not, got ${json(listed)}`);

    // Someone holding an invitation answers it first; once they have declined they may watch
    refused(await joinByCode({ code: game.code, userId: bob.id, observe: true }), 409, 'an invited player asking to watch', /invited/);
    expect((await rowsOf(game.id)).find(row => row.userId === bob.id).status === 'invited', 'whose invitation stands');
    ok(await declineInvite({ gameId: game.id, userId: bob.id }), 'bob declining');
    await purgeData();
    pass('invitations');
  },

  'a guest may watch, with their own token and no other, and the owner may remove an observer': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const zed = await makeGuest();
    const yan = await makeGuest();
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Guests watch' }), 'creating');

    const watching = ok(await joinByCode({ code: game.code, userId: zed.id, guestSessionId: zed.token, observe: true }), 'a guest watching');
    expect(watching.joined === true && watching.player.role === 'observer' && watching.player.userId === zed.id, 'the guest is an observer under their public id');
    expect(!json(watching).includes(zed.token), 'whose token is not in the reply');
    expect((await rowsOf(game.id)).find(row => row.userId === zed.id).guestSessionId === zed.token, 'it is kept on their row, as for a player, so logging in can move it');
    refused(await joinByCode({ code: game.code, userId: yan.id, guestSessionId: zed.token, observe: true }), 400, 'a guest id with someone else\'s token');
    refused(await joinByCode({ code: game.code, userId: yan.id, observe: true }), 400, 'a guest id with no token');
    expect(ok(await listGames({ userId: zed.id }), 'listing').games[0].membership.role === 'observer', 'their list says they are watching');

    refused(await removePlayer({ gameId: game.id, userId: zed.id, actorId: (await makeUser('nosy')).id }), 403, 'someone who is not the owner removing them');
    ok(await removePlayer({ gameId: game.id, userId: zed.id, actorId: ann.id }), 'the owner removing the observer');
    expect(!(await rowsOf(game.id)).some(row => row.userId === zed.id), 'they are gone');
    pass('guests and removal');
  },

  'observers are announced by their own hooks and the guard hears about them, and a player\'s hooks are not used for them': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const dee = await makeUser('dee');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Hooks' }), 'creating');

    await installHooks(['game:observer_joined', 'game:observer_left', 'game:player_joined', 'game:player_left', 'game:before_join'], { refuse: dee.id });
    try {
      ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching');
      ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob playing');
      refused(await joinByCode({ code: game.code, userId: dee.id, observe: true }), 451, 'a guard that refuses an observer');
      expect(!(await rowsOf(game.id)).some(row => row.userId === dee.id), 'who is not seated');
      ok(await leaveGame({ gameId: game.id, userId: cat.id }), 'cat leaving');
      ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching again');
      ok(await removePlayer({ gameId: game.id, userId: cat.id, actorId: ann.id }), 'cat removed');
      ok(await leaveGame({ gameId: game.id, userId: bob.id }), 'bob leaving');

      const seen = hookLog().map(entry => `${entry.event}:${entry.userId === cat.id ? 'cat' : entry.userId === bob.id ? 'bob' : entry.userId === dee.id ? 'dee' : '?'}${entry.stage ? `:${entry.stage}` : ''}${entry.reason ? `:${entry.reason}` : ''}${'observer' in entry ? `:observer=${entry.observer}` : ''}`);
      expect(seen.join(' ') === [
        'game:before_join:cat:observe:observer=true', 'game:observer_joined:cat',
        'game:before_join:bob:accept:observer=false', 'game:player_joined:bob',
        'game:observer_left:cat:left',
        'game:before_join:cat:observe:observer=true', 'game:observer_joined:cat',
        'game:observer_left:cat:removed',
        'game:player_left:bob:left',
      ].join(' '), `unexpected hooks: ${seen.join(' ')}`);
      expect(hookLog().filter(entry => entry.event.startsWith('game:observer_')).every(entry => entry.gameId === game.id && entry.type === WATCHED), 'the observer hooks name the game and its type');
    } finally {
      await removeHooks();
    }
    pass('hooks');
  },

  'the QR code is drawn for anyone who has joined, the watch code is drawn for a full game, and each is refused where it should be': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');
    const stranger = await makeUser('stranger');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'QR' }), 'creating');
    ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching');
    const origin = 'https://games.test';
    const qr = (user, query = {}, id = game.id) => call(qrRoute, { user, params: { id }, query });

    const player = await qr(ann);
    expect(player.code === 200 && player.headers['Content-Type'].startsWith('image/svg+xml') && player.body === qrSvg(joinLink({ origin, path: '/watched/?code={code}', code: game.code })), 'the ordinary code is the type\'s join page with the game\'s code');
    const watch = await qr(ann, { watch: '1' });
    expect(watch.code === 200 && watch.body === qrSvg(joinLink({ origin, path: '/watched/board?code={code}', code: game.code })), 'with ?watch=1 it is the watch page');
    expect(watch.body !== player.body, 'a different code');
    expect((await qr(ann, { watch: 'true' })).body === watch.body, '`true` means the same as `1`');
    expect((await qr(ann, { watch: '0' })).body === player.body, 'and anything else is the ordinary code');

    // An observer holds the code already (they joined with it), so they may be shown it: a TV in the lobby draws it
    expect((await qr(cat)).code === 200 && (await qr(cat, { watch: '1' })).code === 200, 'someone watching gets both');
    expect((await qr(stranger)).code === 404 && (await qr(stranger, { watch: '1' })).code === 404, 'someone who has not joined gets neither, and is not told the game exists');
    expect((await call(qrRoute, { params: { id: game.id } })).code === 401, 'nor someone who is signed out');

    // Full, as far as players go: the player's code is refused and the watch code is not
    ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob taking the last seat');
    expect((await qr(ann)).code === 409 && (await qr(cat)).code === 409, 'the ordinary code is refused for a full game, to a watcher too');
    const full = await qr(ann, { watch: '1' });
    expect(full.code === 200 && full.body === watch.body, 'the watch code is not');

    // A type with no watch page, and one that allows no observers
    const { game: tick } = ok(await createGame({ ownerId: ann.id, type: WATCHED_TICK, name: 'Tick' }), 'creating');
    expect((await qr(ann, { watch: '1' }, tick.id)).code === 404, 'a type with no watchUrl has no watch code');
    const { game: race } = ok(await createGame({ ownerId: ann.id, type: RACE, name: 'Race' }), 'creating');
    expect((await qr(ann, {}, race.id)).code === 404, 'and a type with no joinUrl has no code');
    await withTypes([{ name: 'watch-only', module: './game.js', minPlayers: 1, maxPlayers: 2, watchUrl: '/w/?code={code}' }], async () => {
      const { game: closed } = ok(await createGame({ ownerId: ann.id, type: `${FIXTURE}:watch-only`, name: 'Closed' }), 'creating');
      const refusal = await qr(ann, { watch: '1' }, closed.id);
      expect(refusal.code === 404 && /watch page/.test(refusal.body.error), `a watch page for a type that allows no observers is not drawn, got ${json(refusal)}`);
    });
    pass('qr');
  },

  'the join route takes observe, the types route says what a type allows, and an observer cannot save': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const cat = await makeUser('cat');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Routes' }), 'creating');

    const watching = await call(joinRoute, { user: cat, body: { code: game.code, observe: true } });
    expect(watching.code === 200 && watching.body.joined === true && watching.body.player.role === 'observer', `observe: true over HTTP, got ${json(watching)}`);
    const guest = await makeGuest();
    const asGuest = await call(joinRoute, { guest, body: { code: game.code, observe: true } });
    expect(asGuest.code === 403, `a guest on a site that gives guests no game:play is turned away as before, got ${asGuest.code}`);
    const playing = await call(joinRoute, { user: await makeUser('dee'), body: { code: game.code, observe: 'yes' } });
    expect(playing.body.player.role === 'player', 'only the boolean true observes');
    const refusal = await call(joinRoute, { user: await makeUser('eve'), body: { code: game.code } });
    expect(refusal.code === 409 && /full/.test(refusal.body.error), 'and a player is still refused when it is full');

    const types = (await call(typesRoute, { user: ann })).body.types;
    const type = types.find(entry => entry.id === WATCHED);
    expect(type.maxObservers === 2 && type.watchUrl === '/watched/board?code={code}' && types.find(entry => entry.id === RACE).maxObservers === 0, 'the types route reports observers and the watch page');

    const live = ok(await joinGame({ gameId: game.id, userId: cat.id }), 'an observer opening the game');
    expect(live.channel.endsWith(game.id), 'an observer may open the game, since it is theirs to watch');
    await (await import('../server/utils/live/getManager.js')).default().shutdown();
    pass('routes');
  },

  'observers are in the roster and can subscribe, but cannot send input or save: the engine refuses before the rules run': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    await play.connect(ann);
    await play.connect(bob);
    await play.connect(cat, 'cat-1');
    const stranger = await makeUser('stranger');

    const options = play.realtime.channels.get(play.channel);
    expect(await options.authorize({ user: { id: cat.id } }) === true && await options.authorize({ user: { id: stranger.id } }) === false, 'an observer may subscribe and a stranger may not');

    const snapshot = await play.snapshot(cat);
    expect(snapshot.players[cat.id].role === 'observer' && snapshot.players[cat.id].online === true && snapshot.you === cat.id, 'they are in the roster, flagged and online');
    expect(snapshot.info.maxObservers === 2 && snapshot.info.maxPlayers === 2, 'the snapshot says what the game allows');
    expect(Object.values(snapshot.players).filter(entry => entry.role !== 'observer').length === 2, 'and the players are still the players');

    const before = { ...counts() };
    await play.settle();
    const patched = play.patches().length;
    for(const attempt of [{ type: 'click' }, { type: 'note', text: 'x' }, { type: 'secret', value: 'S' }, { type: 'nonsense' }]){
      const error = await thrown(play.input(cat, attempt, 'cat-1'));
      expect(error?.code === 403 && error.msg === 'Observers cannot play', `${attempt.type} from an observer should be refused with 403, got ${json(error)}`);
    }
    expect(counts().onInput === before.onInput, 'none of it reached the rules');
    await play.settle();
    expect(play.live.api.state.note === undefined && play.patches().length === patched, 'and nothing changed');

    expect((await thrown(play.send(cat, { t: 'save' })))?.code === 403, 'an observer may not save, though this type lets players');
    expect((await play.send(bob, { t: 'save' })).version === 1, 'a player may');
    const noRoute = await call(saveRoute, { user: cat, params: { id: 'x' } });
    expect(noRoute.code === 409, 'the save route knows nothing of a game that is not running');
    expect((await thrown(play.send(cat, { t: 'dance' })))?.code === 403, 'an unknown message from an observer is a refusal too');
    // The engine itself, reached without the channel's handler in front of it
    const direct = await thrown(play.live.input({ userId: cat.id, input: { type: 'click' } }));
    expect(direct?.code === 403 && direct.msg === 'Observers cannot play' && counts().onInput === before.onInput, 'LiveGame refuses an observer\'s input on its own, before the rules');
    expect((await thrown(play.send(cat, null)))?.code === 403, 'so is nothing');
    expect((await thrown(play.send(stranger, { t: 'sync' })))?.code === 403, 'a stranger still cannot read the game');
    await finish(play);
    pass('refusals');
  },

  'the save route refuses an observer in a running game': async ({ pass }) => {
    // Through the real manager the routes use, which is the one that holds the game
    const { default: getManager } = await import('../server/utils/live/getManager.js');
    await purgeData();
    const ann = await makeUser('ann');
    const cat = await makeUser('cat');
    const { game } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Save route' }), 'creating');
    ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching');
    ok(await joinGame({ gameId: game.id, userId: ann.id }), 'the game going live');
    try {
      const refusal = await call(saveRoute, { user: cat, params: { id: game.id } });
      expect(refusal.code === 403 && /Observers cannot play/.test(refusal.body.error), `an observer may not save over HTTP either, got ${json(refusal)}`);
      expect((await call(saveRoute, { user: ann, params: { id: game.id } })).code === 200, 'the owner may');
    } finally {
      await getManager().shutdown();
    }
    pass('save route');
  },

  'a game with a minimum waits for its players, and an observer is not one of them': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 1 });
    const [ann] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    await play.connect(ann);
    await play.connect(cat);

    const error = await thrown(play.input(ann, { type: 'click' }));
    expect(error?.code === 409 && /Waiting for more players \(1 of 2\)/.test(error.msg), `one player and one observer is not two players, got ${json(error)}`);
    expect(play.live.playerCount === 1 && play.live.observerCount === 1, 'the game counts them apart');
    await finish(play);
    pass('minimum');
  },

  'the rules see players only, and an observer\'s connecting is not a player connecting': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2 });
    const [ann, bob] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);
    const before = counts().onDisconnect || 0;
    await play.connect(ann);
    await play.connect(bob);
    await play.connect(cat);
    expect(play.live.api.live.connects === 2 && !(cat.id in play.live.api.live.scores), 'onConnect ran for the two players and not the observer');
    await play.disconnect(cat);
    expect((counts().onDisconnect || 0) === before, 'nor onDisconnect');
    expect(play.live.api.observers.length === 1 && play.live.api.observers[0].online === false, 'though the roster shows them offline');
    expect(play.live.api.players.map(entry => entry.id).sort().join() === [ann.id, bob.id].sort().join(), 'session.players is the players');
    await finish(play);
    pass('presence');
  },

  'observers do not keep a game alive, start its tick, or restart its idle clock': async ({ pass }) => {
    const play = await boot({ type: WATCHED_TICK, count: 1 });
    const [ann] = play.users;
    const cat = await makeUser('cat');
    await play.watch(cat);

    // Only an observer is connected: the tick does not start and the game ends when its idle time is up
    await play.connect(cat, 'cat-1');
    expect(!play.live.runtime.tick, 'an observer does not start the tick');
    await play.clock.advance(2000);
    expect(play.manager.get(play.game.id), 'still within the idle time');
    await play.clock.advance(1100);
    await until(() => !play.manager.get(play.game.id), 'a game with only an observer in it to end when idle');
    expect(play.realtime.removed.includes(play.channel), 'and its channel closed, which tells the observer');

    // With a player connected it runs, and the observer coming and going changes nothing
    const again = await boot({ type: WATCHED_TICK, count: 1 });
    const [bob] = again.users;
    const dee = await makeUser('dee');
    await again.watch(dee);
    await again.connect(bob, 'bob-1');
    await again.connect(dee, 'dee-1');
    expect(again.live.runtime.tick && !again.live.runtime.idle, 'a connected player runs the tick and cancels the idle end');
    await again.disconnect(dee, 'dee-1');
    expect(again.live.runtime.tick && !again.live.runtime.idle, 'an observer leaving does not stop it or start the idle clock');
    await again.disconnect(bob, 'bob-1');
    expect(!again.live.runtime.tick && again.live.runtime.idle, 'the player leaving does');
    await again.connect(dee, 'dee-2');
    const idle = again.live.runtime.idle;
    await again.clock.advance(1000);
    expect(again.live.runtime.idle === idle, 'and an observer arriving does not reset the idle clock');
    await again.disconnect(dee, 'dee-2');
    expect(again.live.runtime.idle === idle, 'nor does one leaving while no player is there');
    await finish(again);
    await finish(play);
    void ann;
    pass('liveness');
  },

  'an observer who stays away past the type\'s limit is removed, and their connections and the owner are treated as a player\'s are': async ({ pass }) => {
    await installHooks(['game:observer_left', 'game:player_left']);
    let play;
    try {
      play = await boot({ type: WATCHED, count: 2 });
      const [ann, bob] = play.users;
      const cat = await makeUser('cat');
      await play.watch(cat);
      await play.connect(ann);
      await play.connect(bob);
      await play.connect(cat, 'cat-1');
      await play.disconnect(cat, 'cat-1');

      await play.clock.advance(1100);
      await until(async () => !(await rowsOf(play.game.id)).some(row => row.userId === cat.id) && hookLog().some(entry => entry.event.endsWith('_left')), 'the absent observer to be removed and announced');
      expect(play.live.api.observers.length === 0 && !(cat.id in (await play.snapshot(ann)).players), 'and to leave the roster');
      const left = hookLog().filter(entry => entry.event.endsWith('_left'));
      expect(left.length === 1 && left[0].event === 'game:observer_left' && left[0].reason === 'absent' && left[0].userId === cat.id && left[0].type === WATCHED, `an observer's departure is an observer hook, with the reason, got ${json(left)}`);
      expect((await rowsOf(play.game.id)).length === 2, 'the players are untouched');
      await finish(play);
    } finally {
      await removeHooks();
    }
    pass('absence');
  },

  'a guest who owned the game hands it to a player and never to an observer, and a game only observers are left in goes': async ({ pass }) => {
    await purgeData();
    const zed = await makeGuest();
    const bob = await makeUser('bob');
    const cat = await makeUser('cat');

    const { game } = ok(await createGame({ ownerId: zed.id, guestSessionId: zed.token, type: WATCHED, name: 'Handover' }), 'creating');
    ok(await joinByCode({ code: game.code, userId: cat.id, observe: true }), 'cat watching first, so they have been here longest');
    await new Promise(resolve => setTimeout(resolve, 5));
    ok(await joinByCode({ code: game.code, userId: bob.id }), 'bob joining to play');
    ok(await deleteGuest({ token: zed.token }), 'the guest being deleted');
    expect((await gameRow(game.id)).ownerId === bob.id && await roleOf(game.id, bob.id) === 'owner' && await roleOf(game.id, cat.id) === 'observer', 'the player who is left owns it, not the observer who was here longest');

    const yan = await makeGuest();
    const { game: lonely } = ok(await createGame({ ownerId: yan.id, guestSessionId: yan.token, type: WATCHED, name: 'Only watchers' }), 'creating');
    ok(await joinByCode({ code: lonely.code, userId: cat.id, observe: true }), 'cat watching');
    ok(await deleteGuest({ token: yan.token }), 'the guest being deleted');
    expect(!(await gameRow(lonely.id)) && !(await rowsOf(lonely.id)).length, 'a game with nobody to play it is deleted, observers\' places with it');
    pass('guest expiry');
  },

  'when a guest logs in, an observer stays an observer, a player is never demoted, and an invitation is left alone': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const watcher = await makeUser('watcher');
    const player = await makeUser('player');
    const invited = await makeUser('invited');

    // A guest who was watching logs in as an account that is a player of the same game: the account keeps its seat
    const g1 = await makeGuest();
    const { game: one } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'One' }), 'creating');
    ok(await joinByCode({ code: one.code, userId: player.id }), 'the account playing');
    ok(await joinByCode({ code: one.code, userId: g1.id, guestSessionId: g1.token, observe: true }), 'the guest watching');
    ok(await mergeGuest({ guestSessionId: g1.token, userId: player.id }), 'merging');
    expect((await rowsOf(one.id)).filter(row => row.userId === player.id).length === 1 && await roleOf(one.id, player.id) === 'player', 'one place, still a player');

    // A guest who was playing logs in as an account that was watching: the seat wins, with the guest's data
    const g2 = await makeGuest();
    const { game: two } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Two' }), 'creating');
    ok(await joinByCode({ code: two.code, userId: watcher.id, observe: true }), 'the account watching');
    ok(await joinByCode({ code: two.code, userId: g2.id, guestSessionId: g2.token }), 'the guest playing');
    await db.update(kempoGamePlayer).set({ data: { hand: ['ace'] } }).where(eq(kempoGamePlayer.userId, g2.id));
    ok(await mergeGuest({ guestSessionId: g2.token, userId: watcher.id }), 'merging');
    const merged = (await rowsOf(two.id)).filter(row => row.userId === watcher.id);
    expect(merged.length === 1 && merged[0].role === 'player' && merged[0].status === 'joined' && json(merged[0].data) === json({ hand: ['ace'] }), `one place, now a player, with the guest's data, got ${json(merged)}`);
    expect((await rowsOf(two.id)).filter(row => row.role !== 'observer' && row.status === 'joined').length === 2, 'and the seats are the same two');

    // A guest who was watching logs in as an account with a pending invitation: the invitation is still there
    const g3 = await makeGuest();
    const { game: three } = ok(await createGame({ ownerId: ann.id, type: WATCHED, name: 'Three' }), 'creating');
    ok(await invitePlayer({ gameId: three.id, userId: invited.id, invitedBy: ann.id }), 'inviting');
    ok(await joinByCode({ code: three.code, userId: g3.id, guestSessionId: g3.token, observe: true }), 'the guest watching');
    ok(await mergeGuest({ guestSessionId: g3.token, userId: invited.id }), 'merging');
    const left = (await rowsOf(three.id)).filter(row => row.userId === invited.id);
    expect(left.length === 1 && left[0].status === 'invited' && left[0].role === 'player', `the invitation stands and was not answered for them, got ${json(left)}`);
    pass('guest merge');
  },

  'a running game whose watcher became a player is handed the right snapshot, with their connection reopened': async ({ pass }) => {
    const play = await boot({ type: WATCHED, count: 2, guestOwner: true });
    const [zed] = play.users;
    const watcher = await makeUser('watcher');
    await play.watch(watcher);
    await play.connect(zed, 'zed-1');
    await play.connect(watcher, 'watcher-1');
    await play.input(zed, { type: 'secret', value: 'ZED-HAND' });
    await play.settle();
    // What is not saved when the guest logs in is lost to the account: the merge happens in the database, which holds what was last saved
    await play.send(zed, { t: 'save' });

    // The merge, as kempo does it: the guest's seat becomes the account's, which was only watching
    ok(await mergeGuest({ guestSessionId: zed.token, userId: watcher.id }), 'merging');
    await play.manager.refresh(play.game.id);

    expect(play.realtime.closed.some(entry => entry.connectionId === 'zed-1') && play.realtime.closed.some(entry => entry.connectionId === 'watcher-1' && /changed/.test(entry.reason)), 'both connections are closed so the browsers reconnect');
    expect(play.live.api.player(watcher.id)?.data.secret === 'ZED-HAND' && play.live.api.observers.length === 0, 'the account is a player in the running game, with the data the guest had');
    await play.connect(watcher, 'watcher-2');
    const snapshot = await play.snapshot(watcher);
    expect(snapshot.players[watcher.id].role === 'owner' && snapshot.private.secret === 'ZED-HAND', `and its snapshot is a player's, got ${json(snapshot.players[watcher.id])}`);
    await finish(play);
    pass('role change');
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
  : skipped('observers');
