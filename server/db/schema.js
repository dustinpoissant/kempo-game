import { pgTable, text, integer, timestamp, jsonb, uniqueIndex, index } from 'drizzle-orm/pg-core';

/*
  Two tables, and nothing in either of them knows what a game is *about*.

  `settings` and `state` are documents. A game type decides their shape; this extension only stores
  them and never looks inside. That is what lets the same two tables hold a small board game and,
  one day, a world with a hundred thousand blocks.

  What is kept here is what has to survive a restart. Positions and other things that change many
  times a second are not: they live in memory for as long as a game is running and are never written
  by the sync path (see server/utils/live).
*/
export const kempoGame = pgTable('kempoGame', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),                       // <extension>:<type>, as declared in that extension's kempo-config.json
  name: text('name').notNull(),
  /*
    The short code a player reads out or pastes to a friend ("K7MQ4D") to let them straight in. Nullable only so
    that a table from before codes existed can be altered in place; update.js gives those games a code.
  */
  code: text('code'),
  ownerId: text('ownerId').notNull(),                 // no FK, matching the other kempo extensions
  settings: jsonb('settings').notNull().default({}),
  state: jsonb('state').notNull().default({}),

  /*
    Bumped by every save, and what a save is compared against. A save only lands if the version in
    the database is the one this process last read, so two processes hosting the same game cannot
    quietly overwrite each other.
  */
  stateVersion: integer('stateVersion').notNull().default(0),

  createdAt: timestamp('createdAt').notNull(),
  updatedAt: timestamp('updatedAt').notNull(),
  savedAt: timestamp('savedAt'),                      // null until the first save
  /*
    Set when the owner ends the game (`endGame`). An ended game is kept, with its players and its last saved state, so it can be shown
    as history, but it is no longer a game anyone can join, open or be invited to, and it is left out of `listGames`.
  */
  endedAt: timestamp('endedAt'),
}, table => [
  // Postgres lets many rows hold NULL in a unique index, so games from before codes existed do not collide.
  uniqueIndex('kempoGameCode').on(table.code),
]);

/*
  Membership. A row per user per game, from the moment they are invited.

  `status` is what makes an invitation a thing that can be declined without deleting the record of it
  having been offered: `invited` then `joined` or `declined`. Only `joined` players can open the live
  channel, send input or read state.

  `data` is per-player data that is saved with the game: a level, an inventory, a spawn point. Like
  `state` it is a document this extension never reads.
*/
export const kempoGamePlayer = pgTable('kempoGamePlayer', {
  id: text('id').primaryKey(),
  gameId: text('gameId').notNull(),
  userId: text('userId').notNull(),
  role: text('role').notNull(),                       // owner | player
  status: text('status').notNull(),                   // invited | joined | declined
  invitedBy: text('invitedBy'),
  invitedAt: timestamp('invitedAt').notNull(),
  joinedAt: timestamp('joinedAt'),
  data: jsonb('data').notNull().default({}),

  /*
    A guest, a visitor who has not logged in, can play. Their `userId` is then their public guest id (`guestPublicId`, a
    one-way hash that starts "guest:"), which is what every other player and every payload sees, and `guestSessionId` is the
    guest's own token, which never leaves the server. It is what lets a guest's games move to their account when they log in
    (`guest:merged`) and be removed when an idle guest is deleted (`guest:expired`). Both are null for a user.

  */
  guestSessionId: text('guestSessionId'),
}, table => [
  /*
    A user is in a game at most once, and "my games" is asked far more often than any other question.
    kempo creates this extension's tables from the column definitions and does not read indexes, so
    install.js creates these two as well; they are declared here so a database built from this schema
    (the test database) has them too.
  */
  uniqueIndex('kempoGamePlayerUnique').on(table.gameId, table.userId),
  index('kempoGamePlayerByUser').on(table.userId),
  index('kempoGamePlayerByGuest').on(table.guestSessionId),
]);
