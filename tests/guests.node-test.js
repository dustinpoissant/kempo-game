import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { createGuest, deleteGuest, mergeGuest, createSession, guestPublicId, db as kempoDb, schema } from 'kempo/server/sdk.js';
import { updateProfile } from 'kempo-profiles/sdk';
import {
  databaseReachable, skipped, install, uninstall, purgeData, makeUser, expect, FIXTURE, db, kempoGame, kempoGamePlayer,
} from './helpers/harness.js';
import { createGame, getGame, listGames, invitePlayer, joinByCode } from '../sdk.js';
import { requirePlayer, requireSession } from '../server/utils/permissions/gate.js';

/*
  Guests: visitors who have not logged in, playing under their public guest id and moving to their account when they
  log in. Real kempo, real hooks (installed from kempo-config.json as a site installs them), a real merge.
*/

const RACE = `${FIXTURE}:click-race`;
const TURNS = `${FIXTURE}:turns`;

const ok = ([error, data], what) => {
  expect(error === null, `${what} should succeed, got ${JSON.stringify(error)}`);
  return data;
};

const refused = ([error, data], code, what) => {
  expect(error?.code === code && data === null, `${what} should be refused with ${code}, got ${JSON.stringify([error, data])}`);
  return error;
};

const tokens = [];
const newGuest = async () => {
  const [error, created] = await createGuest();
  expect(!error, 'could not start a guest');
  tokens.push(created.token);
  return { token: created.token, id: guestPublicId(created.token) };
};

const rowsOf = gameId => db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.gameId, gameId));
const gameRow = async gameId => (await db.select().from(kempoGame).where(eq(kempoGame.id, gameId)))[0];

const grantGuests = async (permission) => {
  await kempoDb.insert(schema.group).values({ name: 'system:Guests', description: 'Every guest', owner: 'system', createdAt: new Date() }).onConflictDoNothing();
  await kempoDb.insert(schema.groupPermission).values({ id: randomUUID(), groupName: 'system:Guests', permissionName: permission, createdAt: new Date() }).onConflictDoNothing();
};
const revokeGuests = permission => kempoDb.delete(schema.groupPermission).where(and(eq(schema.groupPermission.groupName, 'system:Guests'), eq(schema.groupPermission.permissionName, permission)));

const suite = () => ({
  'a guest can start a game and join one, under a public id, with the display name they chose': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const zed = await newGuest();
    const yan = await newGuest();

    ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: '  Zed   Z  ' }), 'a guest choosing a display name');
    const { game } = ok(await createGame({ ownerId: zed.id, guestSessionId: zed.token, type: RACE, name: 'Guest game' }), 'a guest creating a game');
    expect(game.ownerId === zed.id && game.code, 'the owner is the guest\'s public id, and the game has a code');

    const players = ok(await getGame({ gameId: game.id }), 'reading').players;
    expect(players.length === 1 && players[0].userId === zed.id && players[0].role === 'owner' && players[0].name === 'Zed Z', `the guest is a named owner, got ${JSON.stringify(players)}`);
    expect(!JSON.stringify(players).includes(zed.token) && !JSON.stringify(game).includes(zed.token), 'the guest\'s token never appears in what other players are sent');

    // Someone who gave no name is still told apart from other guests
    const joined = ok(await joinByCode({ code: game.code, userId: yan.id, guestSessionId: yan.token }), 'a second guest joining with the code');
    expect(joined.joined === true && /^Guest [0-9A-F]{4}$/.test(joined.player.name), `an unnamed guest is "Guest" and four characters, got "${joined.player.name}"`);
    expect(joined.player.name !== `Guest ${zed.id.slice(-4).toUpperCase()}` || zed.id.slice(-4) === yan.id.slice(-4), 'and not the same as the other guest\'s');

    // A user and a guest in the same game
    const { game: other } = ok(await createGame({ ownerId: ann.id, type: RACE, name: 'Ann\'s' }), 'a user creating a game');
    const named = ok(await joinByCode({ code: other.code, userId: zed.id, guestSessionId: zed.token }), 'a guest joining a user\'s game');
    expect(named.player.name === 'Zed Z' && named.player.role === 'player', 'the guest is a named player');
    const names = ok(await getGame({ gameId: other.id }), 'reading').players.map(player => player.name).sort();
    expect(names.join() === ['Tester ann', 'Zed Z'].sort().join(), `a roster mixes accounts and guests, got ${names}`);

    // Their games are theirs
    const mine = ok(await listGames({ userId: zed.id }), 'listing').games;
    expect(mine.length === 2 && mine.every(entry => entry.membership.status === 'joined'), 'the guest sees both their games');
    expect(!JSON.stringify(mine).includes(zed.token), 'and no token');

    // Joining again is harmless, and a full game is refused for a guest like anyone
    expect(ok(await joinByCode({ code: other.code, userId: zed.id, guestSessionId: zed.token }), 'again').joined === false, 'a guest already in is not added twice');
    refused(await joinByCode({ code: game.code, userId: (await newGuest()).id, guestSessionId: 'nope' }), 400, 'a guest id with a token that is not theirs');
    const late = await newGuest();
    refused(await joinByCode({ code: game.code, userId: late.id, guestSessionId: late.token }), 409, 'a third player in a two player game');
    pass('guest games');
  },

  'a guest cannot be someone they are not': async ({ pass }) => {
    await purgeData();
    const zed = await newGuest();
    const yan = await newGuest();
    const ann = await makeUser('ann');

    refused(await createGame({ ownerId: zed.id, type: RACE, name: 'X' }), 400, 'a guest id with no session');
    refused(await createGame({ ownerId: zed.id, guestSessionId: yan.token, type: RACE, name: 'X' }), 400, 'a guest id with someone else\'s session');
    refused(await createGame({ ownerId: zed.id, guestSessionId: 'made-up', type: RACE, name: 'X' }), 400, 'a made up session');

    const gone = await newGuest();
    await deleteGuest({ token: gone.token });
    refused(await createGame({ ownerId: gone.id, guestSessionId: gone.token, type: RACE, name: 'X' }), 404, 'a guest that no longer exists');

    // A user cannot be passed off as a guest id, nor a guest invited by id
    const { game } = ok(await createGame({ ownerId: ann.id, type: TURNS, name: 'Ann' }), 'a user\'s game');
    refused(await invitePlayer({ gameId: game.id, userId: zed.id, invitedBy: ann.id }), 404, 'inviting a guest by id');
    pass('guest identity');
  },

  'when a guest logs in, their games become their account\'s, and a place in a game is never doubled': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const bob = await makeUser('bob');
    const zed = await newGuest();

    ok(await updateProfile({ personId: zed.id, guestSessionId: zed.token, displayName: 'Zed' }), 'the guest choosing a display name');
    const { game: owned } = ok(await createGame({ ownerId: zed.id, guestSessionId: zed.token, type: TURNS, name: 'Zed owns' }), 'a game the guest owns');
    const { game: joinedOne } = ok(await createGame({ ownerId: ann.id, type: TURNS, name: 'Ann owns' }), 'a game the guest joins');
    ok(await joinByCode({ code: joinedOne.code, userId: zed.id, guestSessionId: zed.token }), 'joining');

    // Bob is already in both: invited to Ann's, and a player in Zed's (so the merge meets a place that exists)
    ok(await joinByCode({ code: owned.code, userId: bob.id }), 'bob joining the guest\'s game with its code');
    ok(await invitePlayer({ gameId: joinedOne.id, userId: bob.id, invitedBy: ann.id }), 'bob invited to ann\'s game');

    const merged = ok(await mergeGuest({ guestSessionId: zed.token, userId: bob.id }), 'merging');
    expect(merged.merged === true, 'the merge happened');

    for(const row of [...await rowsOf(owned.id), ...await rowsOf(joinedOne.id)]){
      expect(row.userId !== zed.id && row.guestSessionId === null, `nothing is left under the guest: ${JSON.stringify(row)}`);
    }
    const ownedRows = await rowsOf(owned.id);
    expect(ownedRows.length === 1 && ownedRows[0].userId === bob.id, 'bob, who was already a player, and the guest, who was the owner, are one place in the game the guest owned');
    expect(ownedRows.find(row => row.userId === bob.id).role === 'owner' && (await gameRow(owned.id)).ownerId === bob.id, 'and he owns it, since the guest did');
    expect(ownedRows.filter(row => row.role === 'owner').length === 1, 'a game has one owner');

    const joinedRows = await rowsOf(joinedOne.id);
    expect(joinedRows.length === 2 && joinedRows.find(row => row.userId === bob.id).status === 'joined', 'the invitation and the guest\'s place became one joined place');
    expect(joinedRows.find(row => row.userId === bob.id).role === 'player', 'who is a player in Ann\'s game');
    expect((await gameRow(joinedOne.id)).ownerId === ann.id, 'and Ann still owns hers');

    expect(ok(await listGames({ userId: bob.id }), 'bob\'s games').games.length === 2, 'bob has both games');
    expect(ok(await listGames({ userId: zed.id }), 'the guest\'s games').games.length === 0, 'the guest id has none');

    // A guest with no overlap simply moves
    const carl = await newGuest();
    const dee = await makeUser('dee');
    const { game: solo } = ok(await createGame({ ownerId: carl.id, guestSessionId: carl.token, type: RACE, name: 'Solo' }), 'a game');
    ok(await mergeGuest({ guestSessionId: carl.token, userId: dee.id }), 'merging a guest with no overlap');
    const soloRows = await rowsOf(solo.id);
    expect(soloRows.length === 1 && soloRows[0].userId === dee.id && soloRows[0].role === 'owner' && (await gameRow(solo.id)).ownerId === dee.id, 'the game and the place moved');
    expect(ok(await getGame({ gameId: solo.id }), 'reading').players[0].name === dee.name, 'and the name is now the account\'s');
    pass('merge');
  },

  'an idle guest being deleted takes their places with them, and a game goes to the player who stays': async ({ pass }) => {
    await purgeData();
    const ann = await makeUser('ann');
    const zed = await newGuest();
    const yan = await newGuest();

    const { game: shared } = ok(await createGame({ ownerId: zed.id, guestSessionId: zed.token, type: TURNS, name: 'Shared' }), 'a game');
    ok(await joinByCode({ code: shared.code, userId: ann.id }), 'ann joining');
    const { game: alone } = ok(await createGame({ ownerId: zed.id, guestSessionId: zed.token, type: TURNS, name: 'Alone' }), 'a game nobody joins');
    const { game: annsGame } = ok(await createGame({ ownerId: ann.id, type: TURNS, name: 'Ann' }), 'a user\'s game');
    ok(await joinByCode({ code: annsGame.code, userId: zed.id, guestSessionId: zed.token }), 'the guest joining it');
    const { game: yans } = ok(await createGame({ ownerId: yan.id, guestSessionId: yan.token, type: TURNS, name: 'Yan' }), 'another guest\'s game');

    ok(await deleteGuest({ token: zed.token }), 'deleting the guest');

    expect(!(await db.select().from(kempoGamePlayer).where(eq(kempoGamePlayer.guestSessionId, zed.token))).length, 'no place is left under the guest');
    const sharedRow = await gameRow(shared.id);
    expect(sharedRow?.ownerId === ann.id, 'the game with another player goes to that player');
    expect((await rowsOf(shared.id)).find(row => row.userId === ann.id).role === 'owner', 'who is now its owner');
    expect(!(await gameRow(alone.id)) && !(await rowsOf(alone.id)).length, 'a game nobody else is in is deleted');
    expect((await rowsOf(annsGame.id)).length === 1 && (await gameRow(annsGame.id)).ownerId === ann.id, 'a game the guest only played in loses the guest and nothing else');
    expect((await gameRow(yans.id)).ownerId === yan.id && (await rowsOf(yans.id)).length === 1, 'another guest\'s game is untouched');
    pass('expiry');
  },

  'a guest may play only where the site gives guests game:play, and a restricted one never': async ({ pass }) => {
    await purgeData();
    const guest = await newGuest();
    const asGuest = (extra = {}) => ({ cookies: {}, guest: { token: guest.token }, ...extra });

    refused(await requirePlayer({ cookies: {} }), 401, 'no login and no guest');
    refused(await requirePlayer({ cookies: { session_token: 'not-a-session' } }), 401, 'a login that is not one');

    await revokeGuests('game:play');
    const refusal = refused(await requirePlayer(asGuest()), 403, 'a guest on a site that does not allow guests');
    expect(/sign in/i.test(refusal.msg), `and is told to sign in, got "${refusal.msg}"`);

    await grantGuests('game:play');
    try {
      const session = ok(await requirePlayer(asGuest()), 'a guest where guests may play');
      expect(session.user.id === guest.id && session.user.guest === true && session.user.name === 'Guest', 'they are their public id, as a guest');
      expect(session.guestSessionId === guest.token, 'the token is kept for the server');
      expect(!JSON.stringify(session.user).includes(guest.token), 'but is not part of the user');

      refused(await requirePlayer(asGuest({ restricted: true })), 403, 'a restricted guest');
      expect((await requireSession(asGuest()))[1].restricted === false, 'restriction is read from the request');

      // A real session beats a guest cookie
      // (the unit tier's database is not seeded with kempo's own groups, which every user permission check reads)
      await kempoDb.insert(schema.group).values({ name: 'system:Users', description: 'Everyone signed in', owner: 'system', createdAt: new Date() }).onConflictDoNothing();
      const ann = await makeUser('ann');
      const [, loggedIn] = await createSession(ann.id);
      const both = ok(await requirePlayer({ cookies: { session_token: loggedIn.sessionToken }, guest: { token: guest.token } }), 'a login with a guest cookie');
      expect(both.user.id === ann.id && both.user.guest === false && !('email' in both.user) && !('passwordHash' in both.user), 'the login is used, and only its id and name are passed on');
    } finally {
      await revokeGuests('game:play');
    }
    pass('guest gate');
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
      for(const token of tokens.splice(0)) await kempoDb.delete(schema.guestSession).where(eq(schema.guestSession.token, token)).catch(() => {});
      await uninstall();
      pass('removed');
    },
  }
  : skipped('guests');
