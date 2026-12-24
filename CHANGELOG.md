# Changelog

All notable changes to `kempo-game` are documented in this file.

## [Unreleased]

### Added

- **Ended games.** `endGame({ gameId, actorId })`, `endGame(gameId)` in the browser and `POST /game/api/games/:id/end`: the owner ends a game, which is kept (new column `kempoGame.endedAt`, added by install/update) as history but closed to everyone (`410`), stopped if it is running, and left out of `listGames` unless `includeEnded` (`{ ended: true }` in the browser) is given. New hook `game:ended_by_owner`.

### Changed

- **Game codes are four characters, and grow only when they must.** A new game gets a four character code (about 920,000 of them); after 20 tries in a row that hit codes already taken it is given a five character one, and so on up to ten. A code is read at any length from four to ten, so the six character codes of existing games keep working. `newCode(length)`, `codeLengthForAttempt(attempt)`, `MIN_CODE_LENGTH`, `MAX_CODE_LENGTH`, `TRIES_PER_LENGTH` and `MAX_CODE_ATTEMPTS` replace `CODE_LENGTH` in `server/utils/games/code.js`.

### Added

- **Private per-player data.** `session.player(id).data`, which was saved with the game and never synced, is now synced to its owner and to nobody else. A player's snapshot has `private` and `pv` (its version); changes are sent as `{ game, t: 'private', pv, changes }` directly to that player's connections on the game's channel (every open tab, found through the realtime hub so a tab that has only just subscribed is included), never published on the channel, and queued behind what is published so they arrive in the order they were made. A change to `data` alone makes the game dirty and is saved. In the browser, `game.private`, `game.pv` and `game.onPrivate(fn)`: a gap in `pv` fetches a snapshot, and every reconnect and restart restores the document. A player who leaves or is removed loses their data with their place.
- **Observers.** A person can join a game to watch: `joinByCode(code, { observe: true })` (browser SDK), `joinByCode({ code, userId, observe: true })` (server SDK) and `POST /game/api/join` with `{ code, observe: true }`. An observer is a `kempoGamePlayer` row with `role: 'observer'`, signed-in users and guests alike. They take no seat: `maxPlayers`, `minPlayers`, fullness, `seatsTaken`, invitations and the QR code's "full" check count players only. They receive the shared documents and no private data, are listed in the roster with `role: 'observer'`, and cannot send input or save (`403`, "Observers cannot play", refused by the engine before the rules run).
- Game type options `maxObservers` (default 0: the type allows no observers; `409` "This game does not allow observers" / "This game has enough observers") and `watchUrl` (like `joinUrl`, with `{code}`).
- `session.observers` (read-only, frozen, no `data`). `session.players` lists players only and `session.player(id)` is `null` for an observer. `onConnect` and `onDisconnect` are not called for observers.
- Hooks `game:observer_joined` and `game:observer_left` (used instead of `game:player_joined` and `game:player_left` for an observer); `game:before_join` has `stage: 'observe'` and an `observer` flag.
- `GET /game/api/games/:id/qr?watch=1` draws the type's `watchUrl` (`404` when it has none or allows no observers), and is not refused when the game is full. `listGames` entries have `observerCount`, and `membership.role` is `observer` for a watched game. `GET /game/api/types` has `maxObservers` and `watchUrl`. The snapshot's `info` has `maxObservers`. `<k-game-lobby>` lists a watched game as "Watching" with a Watch link and Leave, and no code or invitation.
- `GameConnection.observer`.

### Changed

- A game with only observers connected counts as empty: they do not cancel the idle end, restart it or start the tick.
- `removeAfterSeconds` also removes an observer who has been away that long (announced as `game:observer_left`, reason `absent`).
- The roster of a game whose type allows observers can have entries with `role: 'observer'`.
- `game:player_left` for an absent player now carries `type`, as documented (it was missing).
- When a guest logs in, the better of the two places is kept (owner, then player, then observer), and an observer's place never replaces an invitation. When a guest's game owner is deleted, ownership goes to the longest-standing player, never an observer.

### Removed

- **Nicknames.** `setNickname` and `cleanNickname` (server SDK), `setNickname` (browser SDK), `POST /game/api/nickname`, the `nickname` field of `GET /game/api/me`, and the `kempoGameProfile` table. A person's name is their display name in kempo-profiles now.

### Changed

- **Names come from kempo-profiles, which is now required.** Every name kempo-game shows (`players[].name`, the roster of a running game, `GET /game/api/me`) is the person's display name from kempo-profiles' `getPeople`: the display name they chose, then (accounts) the account's name, then (guests) "Guest" and four characters of their id. A person kempo-profiles does not know is "Someone". `kempo-config.json` now declares `"dependencies": ["kempo-profiles"]`, so kempo refuses to install or enable kempo-game without it, and `kempo-profiles >=0.1.0` is a peer dependency. The CI workflows install it too.
- `GET /game/api/me` answers `{ id, name, guest, canPlay, username, avatarUrl }`: `name` is the display name, `username` (`null` for a guest) and `avatarUrl` come from kempo-profiles.
- A new hook handler listens to kempo-profiles' `profiles:updated`: when a display name changes, every game that person is in reads its players again, so a running game shows the new name at once (as `setNickname` used to).
- Guests' display names are chosen in kempo-profiles and move to their account when they log in, as kempo-profiles does; kempo-game's `guest:merged` and `guest:expired` handlers now only move and remove games.
- `npm run link:local` links `../kempo-profiles` too, and the test harness installs kempo-profiles before kempo-game.

### Migration

- Updating a site that has nicknames (`kempoGameProfile`) copies each one to kempo-profiles as the person's display name, unless they already have one, and then drops the table. A nickname that cannot be copied is logged and keeps the table, so the next update tries again; rows already copied are skipped. Running it again changes nothing. See "Moving from nicknames" in the README.

### Fixed

- Creating a game, when its random code collides with another game's, retried through a function that did not exist and so threw instead of trying another code.

## [0.2.0] - 2026-12-23

### Added

- **Nicknames.** Anyone who may play, a user or a guest, set what they were called in every game with `setNickname` (`POST /game/api/nickname`); a guest's nickname came to their account on login. Replaced in 0.3.0 by kempo-profiles' display names.
- **QR codes for joining.** A game type can declare `joinUrl` (`"/my-game/?code={code}"`). `GET /game/api/games/:id/qr` draws a joined player's game as a QR code linking to that page, using bwip-js. `/game/components/ScanCode.js` scans a QR code with the camera (native `BarcodeDetector`, falling back to a bundled ZXing in `/game/vendor/`), and the lobby's join box has a **Scan a code** button. A type without `joinUrl` has no QR code.
- **Guests can play.** A visitor who has not logged in can create a game, join one with its code and play, as a kempo guest session. A guest is a player under their public guest id (`guestPublicId`, a hash that starts `guest:`, so the token never reaches another player) and chooses a display name in kempo-profiles. Off until the site gives `game:play` to the `system:Guests` group. When the guest logs in, `guest:merged` moves their games to the account (one place, not two, when the account was already in the game; owners stay owners) and `guest:merged:committed` makes a running game read its players again; `guest:expired` removes an idle guest's places and hands a game they owned to the player who has been in it longest. New column `guestSessionId` on `kempoGamePlayer` (added by `install.js`), `GET /game/api/me` and `whoAmI()` in the browser SDK. The routes accept a guest wherever they accept a user, and an administrator is never a guest.
- **Game codes.** Every game has a six character code (`game.code`) that a player can share, and `joinByCode({ code, userId })` (server SDK), `joinByCode(code)` (`/game/sdk.js`) and `POST /game/api/join` seat whoever has it, with no invitation, if the game has room. The same `game:before_join` guard applies, a full game is a `409`, and the last seat is taken under a lock. The lobby gets a **Join with a code** box and shows each game's code. Games saved before this get a code when the extension is updated (`update.js` adds the `code` column and index and fills them in).
- **Dashboard widget.** A **Games** widget on the kempo admin dashboard showing how many games exist and the latest ones, with a **Manage games** button, declared in `widgets` in `kempo-config.json`. Needs a kempo with the dashboard; ignored on older versions.

First release.

A generic multiplayer game layer for kempo. It is not a game: it gives a game, which is its own kempo (CMS) extension, saved games with invited players, live sync between their browsers, saving, a backend SDK, hooks and a frontend SDK.

### Games and players

- A game has a name, a type, an owner, settings and state. One player or many: the owner invites by email, invitees accept or decline, the owner removes players and transfers ownership, players leave, and the owner cannot leave without transferring or deleting.
- A game type is declared in the game extension's `kempo-config.json` and read from the extension table, so nothing depends on load order and disabling the extension removes its types. The rules are a module loaded once and kept in memory.
- Access is `game:play` plus membership of the particular game, checked on every join, subscribe and input. The **kempo-game:player** group grants `game:play`; **kempo-game:administrator** adds `game:admin`.
- Limits: games per owner, settings size, state size, and a per-type player range.

### Live sync

- One process-scoped realtime channel per running game, registered when the game goes live and removed when it ends. Delivered in memory, never through Postgres.
- Three documents kept identical on every player's browser: `state` (saved), `live` (never saved by the sync path) and the roster. Writes made through `session.state` and `session.live` are noticed automatically and sent as small change lists, batched per tick, each with a version so a client can tell a patch it has seen, the next one, and a gap.
- A browser connection that stays in step through reconnects, dropped patches and a restarted server, and opens the game again by itself.
- A tick loop that runs only while someone is connected. Events to everyone or to one player.

### Saving

- Automatic on a timer (30 seconds by default, per type overridable, only when something changed), on request, when the last player leaves, and on `shutdownGames()`.
- A save writes `state` and per-player data in one transaction and is compared against a version, so two processes hosting the same game cannot overwrite each other.
- A save can be refused by a `game:before_save` guard, or for exceeding `max_state_bytes`, and the game stays dirty.

### Interface

- `/game/sdk.js`, a `<k-game-lobby>` element, a `/game/` page, and an admin page listing every game with delete.
- Hooks for the whole lifecycle, and guards `game:before_join` and `game:before_save` that fail closed.

### Notes for anyone building on it

- A game must be reached on one process. With several processes, route by game id.
- Measured on one process over loopback: 20 players at 20 inputs a second in a game, and ten such games at once, lost nothing, wrote nothing to the database and had a median of 32 ms and a 99th percentile of 72 ms from one player's input to the others seeing it. See the README for the caveats.
- Requires kempo 4.4 or later, which added `realtime.unregisterChannel` and the browser client's `onSubscribed`.

### Changed

- The `kempo` peer dependency is now `>=4.19.0`, which lets guests open the realtime socket.
- The `kempo-ui` peer dependency is now `>=1.0.0`.
- The `kempo` peer dependency is now `>=4.10.2`.

## [0.1.9] - 2026-10-26
### Changed
- The games list is a kempo-ui table. Delete is a row control, and it asks for confirmation in the usual dialog.
- Requires kempo 4.9.7 (the admin lists use kempo-ui tables).
