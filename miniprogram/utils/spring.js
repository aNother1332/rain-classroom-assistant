// Exact critically damped spring. State is the last presented position, so a
// touch can interrupt or retarget a settling row without jumping to its target.
function createSpring({ value = 0, onUpdate, now = Date.now,
  schedule = fn => setTimeout(fn, 16), cancel = clearTimeout } = {}) {
  let x = value, velocity = 0, target = value, frame = null, previous = 0;
  const omega = 2 * Math.PI / .3;
  function stop() { if (frame !== null) cancel(frame); frame = null; }
  function tick() {
    frame = null;
    const time = now(), dt = Math.max(0, Math.min(.048, (time - previous) / 1000));
    previous = time;
    const displacement = x - target, c = velocity + omega * displacement, decay = Math.exp(-omega * dt);
    x = target + (displacement + c * dt) * decay;
    velocity = (velocity - omega * c * dt) * decay;
    if (Math.abs(x - target) < .12 && Math.abs(velocity) < 2) {
      x = target; velocity = 0; onUpdate(x); return;
    }
    onUpdate(x); frame = schedule(tick);
  }
  return {
    get value() { return x; },
    get velocity() { return velocity; },
    get target() { return target; },
    get running() { return frame !== null; },
    jump(next) { stop(); x = target = next; velocity = 0; },
    to(next, releaseVelocity) {
      if (target === next && frame !== null && releaseVelocity === undefined) return;
      stop(); target = next;
      if (releaseVelocity !== undefined) velocity = releaseVelocity;
      previous = now(); frame = schedule(tick);
    },
    stop,
  };
}
function project(value, velocity) { return value + velocity / 1000 * .99 / (1 - .99); }
function rubberband(value) {
  const edge = value > 0 ? 0 : value < -78 ? -78 : value;
  const extra = value - edge;
  return edge + extra * 26 * .55 / (26 + .55 * Math.abs(extra));
}
module.exports = { createSpring, project, rubberband };
