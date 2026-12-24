# kempo-game

A generic multiplayer game layer for [kempo](https://github.com/dustinpoissant/kempo). It is **not a game**. It has no rules, no board and no map. It gives a game, which is its own kempo (CMS) extension, the parts every multiplayer game needs, so the game is only its rules and its screen.

- **Games with players.** A game is a saved record with a name, a type, an owner, settings and state. It can have one player or many; the owner invites people, who accept or decline, or shares the game's **code** and anyone who has it can join.
- **Two kinds of data, kept apart on purpose.** `state` is what gets saved. `live` is what changes many times a second, such as positions, and is **never written to the database** on its own.
- **Guests can play.** A visitor who has not logged in plays as a kempo guest, with no account. Their games become their account's when they log in. See [Guests](#guests).
- **Live sync.** Every player's browser holds the same `state`, `live` data and roster as the server, through one realtime channel per running game.
- **Private data.** What a player must not share with the others (a hand of cards, a secret word) is written to their own `data`, saved with the game and sent to that player alone. See [Private data](#private-data).
- **Observers.** People can join a game to watch it, for a screen on a TV or a friend looking on: they take no seat, hold no private data and cannot play. See [Observers](#observers).
- **Saving.** On a timer (30 seconds by default, only when something changed), on request, and when the last player leaves.
- **A backend SDK, hooks and a frontend SDK**, plus a lobby element and an admin page.

It is built on kempo's realtime layer (kempo 4.4 or later). The only other thing it needs is [kempo-profiles](https://github.com/dustinpoissant/kempo-profiles), which says what every player is called (see [Names](#names)).

## Contents

- [How it fits together](#how-it-fits-together)
- [Install](#install)
- [Names](#names)
- [Guests](#guests)
- [Writing a game](#writing-a-game)
- [Private data](#private-data)
- [Observers](#observers)
- [The frontend](#the-frontend)
- [Server SDK](#server-sdk)
- [Hooks](#hooks)
- [Saving](#saving)
- [Settings, permissions and groups](#settings-permissions-and-groups)
- [Running it in production](#running-it-in-production)
- [What it can carry](#what-it-can-carry)
- [Tests](#tests)
- [Not included](#not-included)

## How it fits together

```
 browser                                   server (one kempo process)
 ───────                                   ─────────────────────────
 /game/sdk.js  join(gameId)  ──HTTP──▶     joinGame: the game goes live
 GameConnection              ◀─ channel ─  one process-scoped realtime channel per running game
   state / live / players    ── input ──▶  your game's rules (onInput) change state / live
                             ◀─ patches ─  changes, batched per tick, as small change lists
                                           autosave ─▶ Postgres (state only)
```

A game is **live** from the first time someone opens it until it has been empty for a while, is deleted, or the process stops. While live it lives in memory: its `state` and `live` documents, its players and their connections, a save timer and, if the game has a tick rate, a step timer. A game nobody is in costs nothing, so a site with a thousand saved games and ten people playing runs ten.

The documents synced to a player:

| Document | What it is | Who gets it | Saved? | Who writes it |
|---|---|---|---|---|
| `state` | What must survive a restart: the board, the world, progress | Everyone in the game, observers too | Yes, on the timer and on request | Your rules |
| `live` | What changes many times a second: positions, cursors | Everyone in the game, observers too | **Never, unless your game chooses to** | Your rules |
| `players` | Who is in the game: name, role, whether they are online | Everyone in the game, observers too | Membership is; presence is not | kempo-game |
| `private` | One player's own data: a hand, a secret | **That player only** | Yes, with the game | Your rules, through `session.player(id).data` |

Nothing a client sends changes any of them directly. A client sends an **input**, your rules decide what it means, and the resulting changes go out to everyone.

## Install

```bash
npm install kempo-game
```

**kempo-profiles is required.** Install it first (`npm install kempo-profiles`, then from **Admin, then Extensions**): kempo refuses to install or enable kempo-game until kempo-profiles is installed and enabled, and refuses to disable kempo-profiles while kempo-game is. See [Names](#names) for why.

Then install kempo-game from **Admin, then Extensions**. It creates two tables (`kempoGame`, `kempoGamePlayer`), two permissions, two groups and five settings.

Updating from a version that had nicknames (0.2.0)? See [Moving from nicknames](#moving-from-nicknames).

Nobody can play until they hold `game:play` (a guest holds it through `system:Guests`, see [Guests](#guests)), which the **kempo-game:player** group grants. Add the people who should be able to play to it (or grant the permission from another group, which is how a paid tier would eventually work).

## Names

kempo-game keeps no names of its own. Every name a player is shown by comes from [kempo-profiles](https://github.com/dustinpoissant/kempo-profiles), which every site running kempo-game must also run: it gives each person a **display name** (guests too), a username, a picture and a stable card to draw them with, so a person is the same in every game, in chat and on their profile page.

What a player is called is their **display name**, found in this order:

1. the display name the person chose in kempo-profiles;
2. for an account, the account's name;
3. for a guest, "Guest" and four characters of their id (`Guest 1A2B`), so two guests are never alike. A guest's own display name is shown only while kempo-profiles' `guest_display_names` setting is on (it is, by default).

It is the same wherever kempo-game names someone: `players[].name` from `getGame`, `invitePlayer`, `acceptInvite` and `joinByCode`, the roster of a running game (`game.players[id].name`), and `GET /game/api/me`. A person kempo-profiles does not know (an account deleted while its places were still in a game) is shown as "Someone".

A person changes their display name in kempo-profiles (its profile page, `PATCH /profile/api/me`, or `updateProfile` in its SDK), not here. kempo-game listens for kempo-profiles' `profiles:updated` hook and, when a display name changed, tells every game that person is in to read its players again, so a running game shows the new name at once and no one has to rejoin.

A roster is one list sent to everyone in the game, so names are looked up without a viewer: nobody is hidden from anybody in it, and a person's blocks and profile visibility do not apply to it. Whether two people may be put in a game together is a decision for the invitation, not the roster.

### Moving from nicknames

Version 0.2.0 gave each player a nickname of their own in a table, `kempoGameProfile`, with `setNickname`, `POST /game/api/nickname` and a `nickname` field on `GET /game/api/me`. All of that is gone. When a site updates, `update.js` moves each nickname to kempo-profiles as the person's display name, then drops the table:

- A person who **already has a display name** keeps it; the nickname is not copied over it.
- A nickname the site's rules no longer allow (longer than `display_name_max_length`, say) cannot be copied. It is logged, **the table is kept**, and the next update tries again, so nothing is lost. Rows already copied are skipped the next time.
- A row whose person no longer exists, or a guest whose session is gone or who may no longer name themselves, has nothing to move to. It is logged and does not hold the table back.
- Running it again changes nothing.

## Guests

A visitor with no account can create a game, join one with its code and play, as a kempo [guest session](https://github.com/dustinpoissant/kempo/blob/master/docs/guests.md). **It is off until the site allows it**: a guest may play only if the `system:Guests` group holds `game:play` (Admin, Accounts, Groups, `system:Guests`), so a site that does not want guests has none. A restricted guest never plays.

```javascript
// a guest and a user are the same to your rules and your screen
game.players[game.userId]   // { name: 'Zed', role: 'owner', online: true }, the name being the display name
```

- **A guest's id is public, their token is not.** Everywhere a player has an id (`session.players`, `player.id` in your rules, `userId` in a hook, the roster) a guest's is `guestPublicId(token)`, a one-way hash that starts `guest:`, never a uuid. The guest's own token stays in their cookie and in one column the server keeps, and is in no reply, roster or event.
- **Names.** A guest is called "Guest" and four characters of their id until they choose a display name, in kempo-profiles; see [Names](#names). It comes with them to their account when they log in, unless the account already has one (kempo-profiles does that).
- **Where they can go.** A guest can create games, join with a code, play and leave. They cannot be invited (an invitation needs an email) and cannot be an administrator, but can own a game and invite an account to it.
- **Logging in keeps the games.** When a guest logs in or registers, kempo merges them into the account (`guest:merged`). Each game they owned or were in becomes the account's; if the account was already in a game, the two places become one, and the owner stays the owner. A running game is told to read its players again, and the guest's connection is closed, so the browser opens the game again as the account.
- **An idle guest is cleaned up** (`guest:expired`): their places go (kempo-profiles removes their display name). A game they owned goes to the player who has been in it longest, and is deleted only when nobody else is in it.
- **`GET /game/api/me`** says who is asking: `{ id, name, guest, canPlay, username, avatarUrl }`. `name` is the display name, `username` is `null` for a guest and `avatarUrl` is their picture, both from kempo-profiles, so a screen can show who they are and offer a guest a login. To let them choose a name, link to kempo-profiles' page (`/profile/`) or use its browser SDK (`/profile/sdk.js`).

### QR codes

A player who has joined a game can show its QR code, and a friend scans it to open the type's `joinUrl` with the code already in it. `GET /game/api/games/:id/qr` returns it as an SVG (drawn on the server with bwip-js), and only someone who has joined the game gets one, since the code lets a stranger in. The link is built from the request's own host, so it also works behind a proxy that sets `X-Forwarded-Proto`.

`GET /game/api/games/:id/qr?watch=1` (or `watch=true`) draws the type's `watchUrl` instead, the page an observer opens. It is `404` for a type with no `watchUrl` or with `maxObservers` 0, and it is **not** refused when the game is full, since observers need no seat. Anyone who has joined may fetch either code, an observer included: they joined with the code, and a TV showing a game's lobby has to draw it. The player's code is still refused (`409`) when the players' seats are full, for observers too.

`/game/components/ScanCode.js` is the other way round: `scanCode()` opens a dialog with the camera and resolves to what the code said, and `codeFrom(text)` takes the game code out of a join link (or returns the text when it is a code typed out). It uses the browser's `BarcodeDetector` where there is one, and otherwise the bundled ZXing in `/game/vendor/`, so no CDN is loaded. The lobby's join box has a **Scan a code** button that joins as soon as a code is read.

Guests reach the live channel through kempo's realtime layer, which needs kempo 4.19 or later.

## Writing a game

A game is its own extension. It depends on kempo-game and declares what it is in its `kempo-config.json`:

```json
{
  "dependencies": ["kempo-game"],
  "game": {
    "types": [
      {
        "name": "my-game",
        "label": "My game",
        "module": "./game.js",
        "minPlayers": 2,
        "maxPlayers": 2,
        "tickRate": 0,
        "playUrl": "/my-game/play?game={id}"
      }
    ]
  }
}
```

kempo stores that config when the extension is installed, so kempo-game reads it from the database: nothing has to load at startup, and disabling the extension makes its types disappear. A type's id is `<extension>:<name>`. A declaration that cannot be honoured (a bad number, a module path that leaves the package) is left out with a warning rather than half-working.

| Option | Default | |
|---|---|---|
| `name` | | Required |
| `module` | | Required. A path inside your package, starting `./` |
| `label`, `description` | the name | Shown in the lobby |
| `minPlayers`, `maxPlayers` | 1, 1 | Joined players, never observers. Input is refused until `minPlayers` have joined; invitations and joining with a code stop at `maxPlayers` |
| `maxObservers` | 0 | How many people may join to watch, 0 to 200. 0 means the type allows no observers. See [Observers](#observers) |
| `tickRate` | 0 | Steps a second while anyone is connected, up to 60. 0 means the game reacts to input alone |
| `autosaveSeconds` | the site setting | Override how often a changed game is saved. 0 turns it off |
| `idleSeconds` | the site setting | How long an empty running game is kept. 0 keeps it until deleted |
| `removeAfterSeconds` | 0 | Remove a non-owner, a player or an observer, who has been away this long. 0 never |
| `allowPlayerSave` | false | Let any player save, not only the owner |
| `defaultSettings` | `{}` | Settings a new game starts with |
| `playUrl` | none | Where the lobby's Play button goes; `{id}` is the game's id |
| `joinUrl` | none | The page a friend opens to join with the code, such as `"/my-game/?code={code}"`. It is what the game's QR code links to, and without it there is no QR code |
| `watchUrl` | none | The page an observer opens with the code, such as `"/my-game/board?code={code}"`: a site path containing `{code}`. It is what `GET /game/api/games/:id/qr?watch=1` draws. Needs `maxObservers` above 0 to be used |

### The rules module

`module` exports the rules. Every function is optional, and it is loaded once and kept in memory, so handling input never touches the database or the disk.

```javascript
// game.js
export const onCreate = ({ settings, ownerId }) => ({ board: Array(9).fill(null), turn: 'X' });

export const onInput = ({ session, player, input }) => {
  if(input.type !== 'move') throw { code: 400, msg: 'Unknown input' };
  if(session.state.board[input.cell]) throw { code: 409, msg: 'That cell is taken' };
  session.state.board[input.cell] = session.state.turn;
  session.state.turn = session.state.turn === 'X' ? 'O' : 'X';
  return { ok: true };
};
```

| Function | Called | Returns |
|---|---|---|
| `onCreate({ settings, ownerId })` | A game is created | The starting `state` (an object) |
| `onLoad({ session })` | The game goes live | Rebuild `live` from `state` here |
| `onConnect({ session, player })` | A player's first connection opens. Not called for an observer | |
| `onDisconnect({ session, player })` | A player's last connection closes. Not called for an observer | |
| `onInput({ session, player, input })` | A player sent input | The reply that player receives |
| `onTick({ session, dt })` | Each step, `dt` in seconds. Only for a type with a `tickRate` | |
| `onSave({ session, save })` | Just before a save. Edit `save.state` to fold anything from `live` into what is saved | |
| `onEnd({ session })` | The game stopped being live | |

Refuse an input on purpose by throwing `{ code, msg }`: the sender receives that code and message. Anything else you throw is a bug in your rules; it is logged and the sender receives a generic `500`, never the error's text. An error in a callback never stops the game or takes other players down.

### The session

`session` is what your rules see:

| | |
|---|---|
| `session.state` | The saved document. Write to it as you would any object |
| `session.live` | The fast-changing document, never saved by the sync path |
| `session.players` / `session.player(id)` | Players only: `{ id, name, role, online, data }`. `data` is the player's private data (a level, an inventory, a hand), saved with the game and synced to that player alone; see [Private data](#private-data). `session.player(id)` is `null` for an observer and for someone not in the game |
| `session.observers` | Observers only, read-only: `{ id, name, role: 'observer', online }`, frozen and with no `data`. See [Observers](#observers) |
| `session.settings` | A copy of the game's settings |
| `session.setState(value)`, `session.setLive(value)` | Replace a whole document |
| `session.emit(name, data, { to })` | Tell everyone, or the player(s) in `to`. Best effort: an event can be skipped for a client that is behind, so anything that must not be lost belongs in `state` |
| `session.markDirty()` | Say the game should be saved, when what `onSave` will fold in changed without `state` doing so |
| `session.save()` | Save now |
| `session.id`, `session.type`, `session.name`, `session.ownerId` | |

Writes through `session.state` and `session.live` are noticed automatically, and batched into one patch per tick (or as soon as the step that made them ends, for a game with no tick rate). Rules for these documents:

- **JSON only.** Plain objects, arrays, strings, numbers, booleans and `null`.
- **Arrays are sent whole.** Changing one element sends the array, so keep hot data in objects keyed by id rather than in a long array.
- **Write through the document.** A reference you kept to something you assigned into it is not tracked.
- **Assigning an object that is already in the document copies it**, so two places never share one object.

### Two data lanes, and why

A game where players move many times a second must not write each move to the database. Put positions in `live`, and it never is. Put the things that must survive a restart, such as the world, scores and progress, in `state`, and they are saved on the timer. If some of `live` should survive, fold it in from `onSave` and restore it in `onLoad`:

```javascript
export const onSave = ({ session, save }) => { save.state.positions = { ...session.live.positions }; };
export const onLoad = ({ session }) => { session.setLive({ positions: session.state.positions || {} }); };
```

## Private data

`session.player(id).data` is a document that belongs to one player: a hand of cards, a secret word, a hidden role. It is saved with the game, and **only its owner is ever sent it**.

```javascript
export const onInput = ({ session, player, input }) => {
  if(input.type === 'deal'){
    session.player(player.id).data.hand = drawCards(5);   // only this player's browser receives it
    session.state.dealt[player.id] = 5;                   // everyone sees how many cards, never which
  }
};
```

How it is delivered:

- **Snapshot.** A player's snapshot has `private` (their `data`) and `pv` (its version). Nobody else's snapshot has either, and an observer's snapshot has neither key at all.
- **Patches.** A change to `data` is sent as `{ game, t: 'private', pv, changes }`, directly to the connections that player has open on the game's channel, and **never published on the channel**, which everyone in the game, observers included, is subscribed to. Changes are batched like the shared documents: one patch per tick, or as soon as the step that made them ends for a game with no tick rate. A person with two tabs open receives it in both.
- **Versions.** `pv` counts one player's private patches, the way `v` counts the shared ones. The browser applies the next, ignores one it has seen, and fetches a snapshot on a gap.
- **Reconnecting.** A snapshot is fetched on every connect and reconnect, so it restores the document. After a server restart a game starts again from what was saved, and `pv` starts again from 0; the snapshot, not the old version, decides.
- **Saving.** `data` is saved with the game (in the same transaction as `state`) and a change to `data` alone makes the game dirty. It is not part of `state`, is not passed to `onSave`'s `save.state`, and is not counted against `max_state_bytes`.
- **Leaving.** A player who leaves or is removed loses their data with their place (it lives on their row), and their connections are closed. If they join again they start with `{}`. A guest's data is under their public id, like everything else, and moves to their account when they log in only as far as it was last saved.
- **Reading it.** `session.player(id).data` is the same tracked object as `session.state`: writes through it are noticed, and the same rules apply (JSON only, arrays sent whole, write through the document). Write secrets here and **only** here: anything put in `state`, `live` or an event sent to everyone is public. `session.emit(name, data, { to })` is the way to send one player a one-off message.
- **Not in** any other player's snapshot, a patch on the channel, the roster, a `session.emit` event, a hook's data, the log, or what `getGame` and `listGames` return. kempo-game never puts `data` in any of them; a rule that copies it into `state` has made it public.

## Observers

An observer joins a game to watch it. They are a row in `kempoGamePlayer` with `role: 'observer'`. Think of a score board on a TV, or a friend looking on.

Joining needs a type that sets `maxObservers` above 0 and the game's code:

```javascript
const [error, { game, player, joined }] = await joinByCode(code, { observe: true });   // browser; player.role === 'observer'
```

Rules, all of them tested:

- **No seat.** `maxPlayers`, `minPlayers`, "is the game full", `seatsTaken`, invitations and joining with a code count players only. A game whose seats are all taken can still be watched, and observers never stop a player taking the last seat.
- **Limits.** A type with no `maxObservers` refuses with `409` "This game does not allow observers". Past `maxObservers` it refuses with `409` "This game has enough observers". Someone leaving makes room.
- **Who.** Signed-in users and guests (a guest's place is under their public id, like a player's).
- **Never both.** Someone already in the game gets their place back with `joined: false` when they ask to observe, a player included, and an owner stays the owner. An observer who asks to play (without `observe`) is refused with `409`; they have to leave first. Someone holding an invitation has to accept or decline it before observing (`409`). An observer cannot be invited (`409`) or be handed ownership (`409`).
- **What they receive.** `state`, `live`, the roster and events sent to everyone, and nothing private: no `private`, no `pv`. The roster lists them with `role: 'observer'` so a screen can show or hide them.
- **What they cannot do.** Anything but ask for a snapshot. Input, saving and any other message are refused with `403` "Observers cannot play" by the engine itself, before the rules are called; `POST /game/api/games/:id/save` too, even where `allowPlayerSave` is set.
- **What the rules see.** `session.players` has players only and `session.observers` has the observers. `onConnect` and `onDisconnect` are not called for them. `session.player(id)` is `null` for an observer.
- **Presence and idling.** Observers are online or offline in the roster like players, but **a game with only observers connected is empty**: they do not cancel the idle end, restart its clock, or start the tick. The game ends when it has had no player connected for `idleSeconds`, which closes the observers' channel (`410`); a page that must outlive that opens the game again with `join`.
- **Absent observers** are removed after `removeAfterSeconds`, as players are (`0` keeps them for ever, and with a screen that a new guest opens each time that fills `maxObservers`, so set it for such a type). The owner removing an observer is `DELETE /game/api/games/:id/players/:userId`, as for a player.
- **Hooks.** `game:observer_joined` and `game:observer_left` replace `game:player_joined` and `game:player_left` for them. See [Hooks](#hooks).
- **Lists.** `listGames` entries have `membership.role: 'observer'`, and every entry has `observerCount`; `playerCount` and `seatsTaken` leave observers out. The lobby shows such a game as "Watching" with a Watch link (when the type has a `watchUrl`) and Leave, and no code or invitation.
- **A guest who logs in** keeps what they were: a guest who watched stays watching, a guest who played is never turned into an observer by the account having watched, and an invitation the account holds is left alone. When a guest game's owner is deleted, ownership goes to the player who has been in longest, never to an observer, and a game with only observers left is deleted.

## The frontend

`/game/sdk.js` mirrors the server SDK's names and returns the same `[error, data]` tuples:

```javascript
import { listGames, createGame, invitePlayer, acceptInvite, join } from '/game/sdk.js';

const [error, game] = await join(gameId);   // opens the game and resolves with the first snapshot
game.onState(state => draw(state));
game.onLive(live => drawPlayers(live.players));
game.onPlayers(players => drawRoster(players));
await game.send({ type: 'move', cell: 4 });  // resolves with what your rules returned, or rejects with { code, msg }
```

A connection (`GameConnection`) holds `state`, `live`, `players`, `private`, `info` and `userId`, and offers:

| | |
|---|---|
| `send(input)` | Send input. Resolves with the rules' reply, rejects with `{ code, msg }` |
| `save()` | Save now. Owner only unless the type says otherwise |
| `private`, `pv` | This player's own data and its version. `{}` for an observer. See [Private data](#private-data) |
| `observer` | `true` for someone who joined to watch |
| `onState`, `onLive`, `onPlayers`, `onPrivate` | Listen; each is called with the document and `{ changes }` (or `{ snapshot: true }`) |
| `onEvent([name], fn)` | Something the game announced with `session.emit` |
| `onSettings`, `onStatus`, `onClosed`, `onError` | |
| `status` | `connecting`, `live`, `reconnecting` or `closed` |
| `resync()`, `close()` | |

It keeps itself in step. A snapshot is fetched on connect and after every reconnect. Each patch carries a version: the next is applied, one already seen is ignored, and a gap (a patch was skipped for a client that was behind) triggers a fresh snapshot rather than a guess. The same holds for `private` with `pv`: its patches arrive as direct messages to this player's connections, and a private patch that comes on the shared channel is not believed. If the server restarted, the game is opened again by itself and play resumes.

The other calls are `listTypes`, `listGames`, `getGame`, `createGame`, `updateGame`, `deleteGame`, `endGame`, `invitePlayer(gameId, { email })`, `acceptInvite`, `joinByCode(code, { observe })`, `declineInvite`, `leaveGame`, `removePlayer`, `transferOwnership` and, for administrators, `listAllGames`.

### Game codes

## Ended games

`endGame({ gameId, actorId })` (server SDK), `endGame(gameId)` (browser SDK) and `POST /game/api/games/:id/end` let the owner (or a `game:admin`) end a game. It is not deleted: the row, its players and the state it was last saved in stay, so a site can show it as history (`game.endedAt` is set). But it is closed:

- a running game is saved one last time and stopped, which closes every connection to it; a client that reconnects is answered `410` "This game has ended" and `GameConnection` emits `closed` with `{ reason: 'ended' }`;
- `joinByCode`, `joinGame`, `acceptInvite` and `invitePlayer` answer `410`;
- `listGames` leaves it out. `listGames({ includeEnded: true })` (`listGames({ ended: true })` in the browser) includes it, with `endedAt`;
- `getGame` still returns it, with its state.

Ending an ended game changes nothing. The `game:ended_by_owner` hook runs once, after it is marked. (`game:ended` is something else: a running game being stopped, for any reason.)

Every game has a `code`: four letters and numbers (`K7MQ`) from an alphabet with nothing that looks like something else, so it is short and easy to read out and type. Four characters are about 920,000 codes. When a new game keeps meeting codes that are taken (20 tries in a row) its code is one character longer, up to ten, and codes of different lengths live side by side (`K7MQ` and `K7MQ4` are different codes). A code is accepted at any length from four to ten, in any case, with spaces or dashes. It is on the game wherever the game is returned to someone in it (`game.code`), and a player shares it however they like: in a message, on a screen, in a link of the game's own.

```javascript
const [error, { game, joined }] = await joinByCode('k7m-q4d');   // case, spaces and dashes do not matter
if(!error) location.href = `/my-game/play?game=${game.id}`;
```

Joining with a code needs no invitation, only room. It seats the player straight away (a player who was invited, or who declined, is seated too), runs the same `game:before_join` guard as accepting an invitation, and answers `409` when the game is full, `404` when no game has the code and `400` when what was typed cannot be a code. Someone already in the game gets `joined: false` and the game back, so a code or a link can be used twice. The last seat is taken under a lock, so two people arriving together cannot both get it. `POST /game/api/join` with `{ code }` is the same call over HTTP.

`observe: true` (`joinByCode(code, { observe: true })`, `{ code, observe: true }` over HTTP) joins to watch instead, and needs no seat. Only the boolean `true` counts. See [Observers](#observers).

A code is not a password. It is only a way in for someone who has it, to a game that has room, and the game's rules still decide what they may do there. Sites updating from before codes get one for every existing game when the extension updates.

### The lobby

```html
<script type="module" src="/game/components/Lobby.js"></script>
<k-game-lobby></k-game-lobby>            <!-- or type="my-ext:my-game" to offer one game -->
```

My games and invitations, a form to start a new game, a box to join with a game code (each game shows its own code), inviting by email, accepting and declining, leaving and deleting. **Play** goes to the type's `playUrl`. `/game/` is a page with just the lobby in it.

`hide-create` and `hide-join` leave out the new game form and the join-with-a-code box, for a page that has its own and only wants the list. A `created` event (with `detail.game`) fires when the lobby makes a game, and `joined` when it joins one with a code.

## Server SDK

```javascript
import { createGame, invitePlayer, joinGame, getSession } from 'kempo-game/sdk';
```

Everything returns `[error, data]`. These are the *data* operations: the routes decide who may call them. Pass `actorId` and the rules that belong to a game itself (only the owner invites, the owner cannot leave) are enforced here too; leave it off for server code that has already decided it is allowed.

| Function | |
|---|---|
| `createGame({ ownerId, type, name, settings, guestSessionId })` | The creator is the joined owner. Settings are merged over the type's defaults. A guest owner is their public id with `guestSessionId` their token, which has to match and belong to a guest that exists |
| `getGame({ gameId })` | `{ game (with state), players, live }` |
| `listGames({ userId })` | Games and invitations for one user |
| `listAllGames({ limit, offset })` | Every game |
| `updateGameDetails({ gameId, actorId, name, settings })` | Owner only when `actorId` is given |
| `deleteGame({ gameId, actorId })` | Deletes the game and everyone's place in it |
| `endGame({ gameId, actorId })` | The owner ends the game: it is kept (with its players and last saved state) as history but is closed to everyone, see Ended games |
| `invitePlayer({ gameId, userId \| email, invitedBy })` | Fails when the game is full, counting invitations |
| `acceptInvite`, `declineInvite`, `leaveGame` | `({ gameId, userId })` |
| `joinByCode({ code, userId, guestSessionId, observe })` | Seats the user in the game with that code, if it has room, or with `observe: true` makes them an observer (no seat). Returns `{ game, player, joined }`. For a guest pass their public id as `userId` and their token as `guestSessionId` |
| `removePlayer({ gameId, userId, actorId })` | The owner removes anyone but themselves; a player only themselves |
| `transferOwnership({ gameId, toUserId, actorId })` | To a player who has joined |
| `joinGame({ gameId, userId })` | Makes the game live and returns its `channel` |
| `saveGame({ gameId })` | Save a running game now |
| `getSession({ gameId })` | The live session of a game this process is running, or `null`. It is the object the rules see, `session.players[].data` included: for server code you trust |
| `listTypes()`, `getType(id)` | |
| `shutdownGames()` | Save and stop every running game. Call it from a graceful shutdown |

Limits are `400` for malformed input, `403` for a rule, `404`, `409` for a conflict (full, already invited, not joined), `413` for something over its size limit and `429` for owning too many games.

## Hooks

Other extensions react to games through kempo's hooks. Hooks are for **lifecycle**, not for input: kempo runs them one at a time and reads the hook table on every call, which suits an event that happens once and not one that happens twenty times a second. Per-input work belongs in your rules.

| Event | Data | |
|---|---|---|
| `game:created` | `{ gameId, type, ownerId }` | |
| `game:deleted` | `{ gameId, type, ownerId }` | |
| `game:ended_by_owner` | `{ gameId, type, ownerId }` | |
| `game:player_invited` | `{ gameId, type, userId, invitedBy }` | |
| `game:player_joined` | `{ gameId, type, userId }` | Accepting an invitation, or joining with a code. Never for an observer |
| `game:player_left` | `{ gameId, type, userId, reason }` | `reason` is `left`, `removed` or `absent`. Never for an observer |
| `game:observer_joined` | `{ gameId, type, userId }` | Joining with a code to watch |
| `game:observer_left` | `{ gameId, type, userId, reason }` | An observer left (`left`), was removed by the owner (`removed`) or was away too long (`absent`) |
| `game:ownership_changed` | `{ gameId, type, from, to }` | |
| `game:started` | `{ gameId, type }` | The game went live on this process |
| `game:ended` | `{ gameId, type, reason }` | `idle`, `deleted`, `shutdown`, `stale`, `error` or `ended` |
| `game:saved` | `{ gameId, type, version, reason }` | `autosave`, `requested`, `manual` or `end` |
| `game:before_join` | `{ gameId, type, userId, stage, observer }` | **Guard.** `stage` is `accept` (also used for joining with a code to play), `observe` (joining with a code to watch) or `play` (opening the game, as a player or an observer). `observer` is `true` for someone watching |
| `game:before_save` | `{ gameId, type, reason, actorId }` | **Guard** |

A guard refuses by throwing `{ code, msg }`, and the player receives that code and message. Anything else it throws, or a database that cannot be reached, refuses with a generic `403` and logs the cause, so a broken guard fails closed and never leaks why.

kempo-game also **listens** to three hooks, declared in its `kempo-config.json`: `guest:merged` and `guest:expired` (a guest logged in, or an idle one is deleted: their games move to the account, or go), and kempo-profiles' `profiles:updated` (a display name changed: the games that person is in read their players again; see [Names](#names)).

## Saving

A running game is saved when:

- its timer fires and something changed (`autosave_seconds`, 30 by default, or the type's own), and never when nothing did;
- the owner asks (`game.save()`, or `POST /game/api/games/:id/save`), or any player if the type allows it;
- the last player leaves and the game ends;
- `shutdownGames()` runs.

A crash loses up to one autosave interval of `state`, and all of `live` unless your game folds it into `state`. A save writes `state` and every player's `data` in one transaction, is refused with a `413` over `max_state_bytes` (5 MB by default) and stays dirty so nothing is lost by the refusal, and can be refused by a `game:before_save` guard.

**A save is compared against a version.** It only lands if the version in the database is the one this process last read, then increments it. If another process has saved the game since (two processes both believed they were hosting it), the save is refused, this session ends and its players rejoin against what is stored, rather than one server quietly overwriting the other.

## Settings, permissions and groups

| Permission | |
|---|---|
| `game:play` | Create games, accept invitations, play. Granted by **kempo-game:player**, or to guests by giving it to the `system:Guests` group |
| `game:admin` | See every game and delete any. Granted by **kempo-game:administrator**, with `game:play` |

Reaching the admin page also needs the site's own admin access. Membership of a particular game is checked on every join, subscribe and input.

| Setting | Default | |
|---|---|---|
| `autosave_seconds` | 30 | How often a running game with unsaved changes is saved. 0 turns automatic saving off |
| `idle_seconds` | 30 | How long an empty running game is kept before it is saved and stopped |
| `max_state_bytes` | 5000000 | The largest saved state |
| `max_settings_bytes` | 100000 | The largest game settings |
| `max_games_per_user` | 50 | Games one user may own. 0 is unlimited |

Realtime limits (per connection and per user) are kempo's: `KEMPO_REALTIME_MAX_MESSAGES_PER_SECOND` (100) and `KEMPO_REALTIME_MAX_CONNECTIONS_PER_USER` (10). A game taking input faster than a hundred messages a second per player needs the first raised.

## Running it in production

- **One process hosts a game.** A game's channel is delivered in memory on the process that runs it and never through Postgres, which is what makes twenty updates a second from each of twenty players affordable. Everyone in a game must therefore reach the same process. A default kempo install is one process and this never comes up. With several, route by game id (a sticky route on the game's URL or a cookie) at the load balancer. Someone connected to a process that is not running their game is refused with a `404`, and the frontend then opens the game again on the process it reached.
- **Behind a proxy**, set kempo-server's `websocket.trustProxy` so its per-address limits count the visitor and not the proxy.
- **Shut down gracefully.** Call `shutdownGames()` when the process is asked to stop; otherwise up to one autosave interval of changes is lost.
- **A patch has to fit in 1,000,000 bytes**, kempo's limit for one message on a channel. A tick that changes more than that (replacing a huge array, say) is refused and logged, and the players would then fall out of step and resync. Keep large data in objects changed piece by piece. The full snapshot a player receives when they join is not subject to that limit but is sent whole, so a very large world makes for a slow join.
- **Inviting by email tells the owner whether an account exists** for that address. That is the price of being able to invite someone by the address you know.

## What it can carry

Measured with `tests/capacity.node-test.js`: a real kempo-server, 20 players in a game each clicking 20 times a second, every click stamped and timed as it arrives at the other 19 players (through the socket, the game's rules, the tick that batches the change, the patch and the client applying it). Once with one game and once with ten at the same time, on one process.

| | Clicks a second in | p50 | p95 | p99 | Slowest | Lost | Database writes |
|---|---|---|---|---|---|---|---|
| 1 game, 20 players | 398 | 32 ms | 63 ms | 64 ms | 66 ms | 0 | 0 |
| 10 games, 200 players | 3,975 | 32 ms | 66 ms | 72 ms | 79 ms | 0 | 0 |

The median is about half a tick: at 20 steps a second a change waits, on average, 25 ms for the tick that carries it, and a higher `tickRate` lowers it. Read the numbers with their caveats: it is loopback, so the network contributes nothing and a real player adds their round-trip time to every figure; the clients share the machine and an event loop with each other and the measurement; and the players in the ten-game run share sockets, one per user. A turn-based game costs almost nothing by comparison.

## Tests

```bash
docker compose up -d                                              # a throwaway Postgres on port 5440
npm install && npm run link:local                                 # kempo, kempo-profiles, kempo-server and kempo-ui from sibling checkouts
DATABASE_URL=postgresql://kempo:kempo@localhost:5440/kempo_game_test npx drizzle-kit push --force
DATABASE_URL=postgresql://kempo:kempo@localhost:5440/kempo_game_test npm test
```

The suites install kempo-profiles first, from `node_modules/kempo-profiles`, the way a site does (kempo refuses kempo-game without it). A checkout beside this one is linked in by `npm run link:local`.

The database suites report `(SKIPPED)` and count as passing when no database is reachable, so check for that word before trusting a green run. They also refuse to run against a database whose name does not end in `_test`, because they delete every game and every test user.

What is covered, and each property has been checked to fail when the code providing it is removed:

- `tracker` and `connection`: the change format converges under random writes, and the browser connection stays in step through gaps, repeats, slow snapshots and a restarted server. No database.
- `games`: creating, inviting, accepting, leaving, removing, transferring, limits and hooks, against a real database and a real install.
- `private-data` and `observers`: private data (what is sent to whom, versions, tabs, saving and restoring, leaving, guests) with a sweep that proves another player's data is nowhere in anything a player, an observer or the channel is handed, and every rule of observers (seats, limits, refusals, hooks, QR, idling, merging).
- `live`: a running game with the clock and realtime replaced, so half a minute of autosaves runs in a moment: batching, saving only what changed, the version check, ending, presence and removal.
- `names`, `migration` and `requirements`: where names come from (a display name, the account's name, a guest's), a display name changing in a running game, the move from nicknames, and kempo refusing to install without kempo-profiles.
- `click-race`: a real server, real users and real WebSocket clients playing the test game to a win.
- `capacity`: the figures above.

The test game, "click race", lives in `tests/fixtures` and is never published. Two players click as fast as they can and the first to the target wins: the scores are `live` and never saved, the result is `state` and saved once.

## Not included

- **A game.** Rules, rendering and content belong to your extension.
- **Several processes running one game.** See [Running it in production](#running-it-in-production).
- **Client-side prediction, interpolation and lag compensation.** A game does those in its own client code.
- **Matchmaking, public game lists and chat.** Chat is a channel a game or another extension can add. Observers watch a game they have the code of; there is no list of games to watch.
- **Billing.** Access is `game:play` plus membership, which is where a paywall would sit; nothing here charges anyone.
- **Save history or undo.** One current state per game.

## Dashboard widget

Adds a **Games** widget to the kempo admin dashboard showing how many games exist and the latest ones, with a **Manage games** button. It is declared in `widgets` in `kempo-config.json` and registered when the extension is installed or updated; people only see it if they hold its permission, and can hide, reorder or resize it from the dashboard's Customize dialog. Needs a kempo with the dashboard (see kempo's `docs/dashboard.md`); on an older kempo the entry is ignored.
