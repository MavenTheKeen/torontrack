// Plays recorded /api/lines responses through Live as the page does, and measures how the
// trains are drawn. Run in a page of the site by tests/test_simulator_motion.py and
// scripts/live_motion.py. `method` is "before" (each train placed straight on its estimate,
// with a 4 s glide after a refresh: Live until v1.3) or "after" (simulator-motion.mjs).
async ({ record, method, still = false }) => {
  const { readLive, placeTrain } = await import("/static/js/simulator-live.mjs");
  const { createMotion } = await import("/static/js/simulator-motion.mjs");
  const POLL = 20, FRAME = 0.1, GLIDE = 4, STILL = 5;
  const { stops } = record, n = stops[0].length;
  const line = { n, length: stops[0][n - 1], stops, stopOf: (d, i) => (d ? n - 1 - i : i), stationOf: (d, k) => (d ? n - 1 - k : k) };
  const reads = record.snapshots.map(readLive);
  const ids = new Map();
  const idOf = (name) => { if (!ids.has(name)) ids.set(name, -1 - ids.size); return ids.get(name); };
  const motion = createMotion();
  let data = null, shifts = new Map(), accepted = 0, shown = new Map();
  const start = reads[0].at, end = reads[reads.length - 1].at + POLL;

  const estimates = (now) => new Map(data.trains.map((t) => [idOf(t.id), { d: t.d, ...placeTrain(line, t, now) }]));
  function drawnAt(now, first) {
    if (first) {
      let read = reads[0];
      for (const r of reads) if (r.at <= now) read = r;
      if (read !== data) {
        data = read;
        if (method === "after") motion.accept(line, data.trains, now, idOf);
        else {
          accepted = now;
          shifts = new Map();
          for (const [id, t] of estimates(now)) {
            const was = shown.get(id);
            if (was && was.d === t.d && Math.abs(was.pos - t.pos) < 2500) shifts.set(id, was.pos - t.pos);
          }
        }
      }
    }
    if (method === "after") {
      motion.advance(line, now);
      return new Map(motion.trains().map((t) => [t.id, { d: t.d, pos: t.pos, at: t.at, fade: t.fade, placed: t.placed, estimate: placeTrain(line, t.data, now).pos }]));
    }
    const left = still ? 0 : Math.max(0, 1 - (now - accepted) / GLIDE);
    return new Map([...estimates(now)].map(([id, t]) => [id, { d: t.d, at: t.at, fade: 1, estimate: t.pos, pos: t.pos + (shifts.get(id) || 0) * left }]));
  }

  const out = { trainMinutes: 0, backwardMoves: 0, backwardMetres: 0, jumps: 0, fadedMoves: 0, stoppedShare: 0, stoppedBetween: 0, longestStop: 0, offMetres: 0, topSpeed: 0, changes: 0 };
  const runs = new Map();
  let seconds = 0, stopped = 0, between = 0, frame = 0, drawnLast = -Infinity;
  for (let now = start; now < end; now = start + ++frame * FRAME) {
    const next = drawnAt(now, frame % Math.round(POLL / FRAME) === 0);
    if (still && now - drawnLast < STILL) continue; // Reduced motion draws every few seconds.
    const dt = still ? STILL : FRAME;
    drawnLast = now;
    for (const [id, t] of next) {
      const was = shown.get(id);
      if (!was || was.d !== t.d) { if (frame) out.changes += 1; runs.set(id, { back: 0, jumping: false, stop: 0 }); continue; }
      const run = runs.get(id), moved = t.pos - was.pos;
      seconds += dt;
      out.offMetres += Math.abs(t.pos - t.estimate) * dt;
      if (t.placed !== was.placed) { out.fadedMoves += 1; continue; } // Faded out, moved, faded in.
      if (t.fade < 0.05) continue;
      out.topSpeed = Math.max(out.topSpeed, Math.abs(moved) / dt);
      if (moved < -0.01) {
        out.backwardMetres -= moved;
        run.back -= moved;
        if (run.back >= 5 && run.back + moved < 5) out.backwardMoves += 1;
      } else run.back = 0;
      const jumping = Math.abs(moved) > 25 * dt; // Faster than any TTC train.
      if (jumping && !run.jumping) out.jumps += 1;
      run.jumping = jumping;
      if (Math.abs(moved) < 0.05 * dt) {
        stopped += dt;
        run.stop += dt;
        out.longestStop = Math.max(out.longestStop, run.stop);
        if (!stops[t.d].some((m) => Math.abs(m - t.pos) < 5)) between += dt;
      } else run.stop = 0;
    }
    if (frame) for (const id of shown.keys()) if (!next.has(id)) out.changes += 1;
    shown = next;
  }
  out.trainMinutes = seconds / 60;
  out.stoppedShare = stopped / seconds;
  out.stoppedBetween = between / seconds;
  out.offMetres /= seconds;
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
}
