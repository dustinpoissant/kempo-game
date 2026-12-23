/*
  The rules of a game in the smallest form that exercises all of kempo-game: scores that change many
  times a second (`live`, never saved), and a result that must survive a restart (`state`, saved).

  It is the same module behind three declared types, which differ only in how they are configured.
*/

export const onCreate = ({ settings }) => ({ status: 'racing', winner: null, target: settings.target ?? 100, rounds: 0 });

export const onLoad = ({ session }) => {
  const scores = {};
  for(const player of session.players) scores[player.id] = 0;
  session.setLive({ scores, stamps: {}, connects: 0 });
};

export const onConnect = ({ session, player }) => {
  if(session.live.scores[player.id] === undefined) session.live.scores[player.id] = 0;
  session.live.connects++;
};

/* The tests count what the rules were asked, to prove that an input refused by the engine never reached them */
const COUNTS = Symbol.for('kempo.game.test.rules');
const count = (name) => {
  const counts = (globalThis[COUNTS] ||= {});
  counts[name] = (counts[name] || 0) + 1;
};

export const onDisconnect = () => count('onDisconnect');

export const onInput = ({ session, player, input }) => {
  count('onInput');

  /* Private data: what is written to a player's own `data` reaches that player and nobody else */
  if(input?.type === 'secret'){
    session.player(player.id).data.secret = input.value;
    return { ok: true };
  }
  if(input?.type === 'secretKey'){
    session.player(player.id).data[input.key] = input.value;
    return { ok: true };
  }
  if(input?.type === 'clearSecret'){
    delete session.player(player.id).data.secret;
    return { ok: true };
  }
  if(input?.type === 'who'){
    return { players: session.players.map(entry => entry.id), observers: session.observers.map(entry => entry.id), hasData: session.players.map(entry => 'data' in entry) };
  }
  if(input?.type === 'whisperPrivate'){
    // A rule that tells one player something through an event, as the existing whisper does
    session.emit('whisper', { text: session.player(player.id).data.secret }, { to: player.id });
    return { ok: true };
  }

  if(input?.type === 'trackTicks'){
    session.live.trackTicks = true;
    return { ok: true };
  }
  if(input?.type === 'note'){
    session.state.note = input.text;
    return { ok: true };
  }
  if(input?.type === 'announce'){
    session.emit('announcement', { from: player.name, text: input.text });
    return { ok: true };
  }
  if(input?.type === 'whisper'){
    session.emit('whisper', { from: player.name, text: input.text }, { to: input.to });
    return { ok: true };
  }
  if(input?.type === 'throw') throw new Error('secret internal detail');
  if(input?.type === 'refuse') throw { code: 418, msg: 'No' };
  if(input?.type !== 'click') throw { code: 400, msg: 'Unknown input' };

  if(session.state.status === 'finished') throw { code: 409, msg: 'The race is over' };

  // The capacity test stamps each click so it can time how long the other players take to hear of it
  if(typeof input.t === 'number') session.live.stamps[player.id] = input.t;

  const scores = session.live.scores;
  scores[player.id] = (scores[player.id] || 0) + 1;

  if(scores[player.id] >= session.state.target){
    session.state.status = 'finished';
    session.state.winner = player.id;
    session.state.finalScores = { ...scores };
  }

  return { score: scores[player.id] };
};

export const onTick = ({ session }) => {
  if(session.live.trackTicks) session.live.ticks = (session.live.ticks || 0) + 1;
};

export const onSave = ({ session, save }) => {
  if(session.state.keepScores) save.state.savedScores = { ...session.live.scores };
};
