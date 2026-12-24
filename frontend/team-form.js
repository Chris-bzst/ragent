// The figure of a colleague: a coloured shape with eyes that shows, without a
// word, whether they are free, at work, waiting for you or away.
(function () {
  // field: their colour on the page; form: the figure on it.
  const COLOURS = [
    { field: '#2b44ff', ink: '#ffffff', form: '#ff9ccb', eye: '#14110f' },
    { field: '#ff5a36', ink: '#1a0b06', form: '#ffe04a', eye: '#1a0b06' },
    { field: '#ffc629', ink: '#1a1405', form: '#e8402a', eye: '#ffffff' },
    { field: '#8fd3ff', ink: '#08131c', form: '#1d2bd8', eye: '#ffffff' },
    { field: '#f7a8d0', ink: '#22061a', form: '#8a1538', eye: '#ffffff' },
    { field: '#7a1f3d', ink: '#ffffff', form: '#ffb48f', eye: '#2a0713' },
    { field: '#12a4a0', ink: '#031615', form: '#fff3c9', eye: '#031615' },
  ];
  const LOBES = [[6, 0.085], [3, 0.12], [4, 0.1], [5, 0.12], [2, 0.17], [8, 0.07], [7, 0.09]];
  const MOOD = { // energy, speed, turning
    idle: [0.35, 0.6, 0.03], working: [1, 2.6, 0.5], background: [0.6, 1.3, 0.16], asks: [0.5, 1.2, 0], away: [0.1, 0.25, 0],
  };
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const forms = new Set();
  const look = { x: 0, y: 0 };

  // The lead has the first colour; the others keep theirs whoever comes and goes.
  function cast(members) {
    const out = {};
    const taken = new Set([0]);
    for (const m of [...members].sort((a, b) => a.id.localeCompare(b.id))) {
      if (m.lead) { out[m.id] = 0; continue; }
      let h = 0;
      for (const c of m.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
      let i = 1 + (h % (COLOURS.length - 1));
      for (let n = 0; taken.has(i) && n < COLOURS.length; n++) i = (i % (COLOURS.length - 1)) + 1;
      taken.add(i);
      out[m.id] = i;
    }
    return out;
  }

  const NS = 'http://www.w3.org/2000/svg';
  const node = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  class Form {
    constructor(kind) {
      this.svg = node('svg', { viewBox: '-110 -110 220 220', 'aria-hidden': 'true' });
      this.body = node('path', {});
      this.eyes = [node('ellipse', {}), node('ellipse', {})];
      this.svg.append(this.body, ...this.eyes);
      this.t = Math.random() * 50;
      this.turn = 0;
      this.now = [...MOOD.idle];
      this.gx = 0; this.gy = 0; this.lid = 1; this.nap = 0;
      this.blink = 1 + Math.random() * 4;
      this.mood = 'idle';
      this.dress(kind);
      forms.add(this);
      this.step(0);
      run();
    }

    dress(kind) {
      this.kind = kind;
      this.body.setAttribute('fill', COLOURS[kind].form);
      for (const e of this.eyes) e.setAttribute('fill', COLOURS[kind].eye);
    }

    drop() { forms.delete(this); }

    step(dt) {
      const goal = MOOD[this.mood] || MOOD.idle;
      const ease = dt ? 1 - Math.exp(-dt * 3) : 1;
      this.now = this.now.map((v, i) => v + (goal[i] - v) * ease);
      const [energy, speed, turning] = this.now;
      this.t += dt * speed;
      this.turn += dt * turning;
      const [k, a] = LOBES[this.kind];
      const { t } = this;
      const pts = [];
      const N = 60;
      const hop = this.mood === 'asks' ? Math.abs(Math.sin(t * 2.2)) * 9 : 0;
      this.nap += ((this.mood === 'away' ? 1 : 0) - this.nap) * ease;
      for (let i = 0; i < N; i++) {
        const th = (i / N) * Math.PI * 2;
        const r = 80 * (1 + a * Math.cos(k * (th + this.turn)) + energy * (0.05 * Math.sin(2 * th + t) + 0.045 * Math.sin(3 * th - t * 1.3) + 0.02 * Math.sin(5 * th + t * 2.1)));
        pts.push([r * Math.cos(th) * (1 + 0.1 * this.nap), r * Math.sin(th) * (1 - 0.38 * this.nap) + 30 * this.nap - hop]);
      }
      let d = '';
      for (let i = 0; i < N; i++) {
        const p = pts[i]; const q = pts[(i + 1) % N];
        const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
        d += i ? `Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${m[0].toFixed(1)} ${m[1].toFixed(1)}` : `M${m[0].toFixed(1)} ${m[1].toFixed(1)}`;
      }
      const q = pts[1]; const p = pts[0];
      this.body.setAttribute('d', `${d}Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${((p[0] + q[0]) / 2).toFixed(1)} ${((p[1] + q[1]) / 2).toFixed(1)}Z`);
      // At work the eyes are on the work; otherwise on you.
      const gaze = this.mood === 'working' ? [Math.sin(t * 0.9) * 0.9, 0.7] : this.mood === 'away' ? [0, 0.6] : [look.x, look.y];
      this.gx += (gaze[0] - this.gx) * (dt ? 1 - Math.exp(-dt * 7) : 1);
      this.gy += (gaze[1] - this.gy) * (dt ? 1 - Math.exp(-dt * 7) : 1);
      this.blink -= dt;
      if (this.blink < -0.13) this.blink = 2 + Math.random() * 5;
      const lid = this.mood === 'away' ? 0.12 : this.blink < 0 ? 0.1 : 1;
      this.lid += (lid - this.lid) * (dt ? 1 - Math.exp(-dt * 40) : 1);
      this.eyes.forEach((e, i) => {
        e.setAttribute('cx', ((i ? 17 : -17) + this.gx * 17).toFixed(1));
        e.setAttribute('cy', (-8 + this.gy * 14 + 34 * this.nap - hop).toFixed(1));
        e.setAttribute('rx', 7.5);
        e.setAttribute('ry', (12 * this.lid).toFixed(1));
      });
    }
  }

  let going = false;
  let last = 0;
  function frame(ms) {
    if (still.matches || !forms.size) { going = false; for (const f of forms) f.step(0); return; }
    const dt = Math.min(0.1, (ms - last) / 1000);
    if (dt > 0.03) { last = ms; for (const f of forms) f.step(dt); } // 30 a second is plenty
    requestAnimationFrame(frame);
  }
  function run() {
    if (going) return;
    going = true;
    requestAnimationFrame(frame);
  }
  still.addEventListener('change', run);

  window.Figures = {
    COLOURS, cast,
    make: (kind) => new Form(kind),
    mood: (f, mood) => { if (f.mood !== mood) { f.mood = mood; run(); } },
    // Where the eyes go: -1…1 from the middle of the page.
    look: (x, y) => { look.x = Math.max(-1, Math.min(1, x)); look.y = Math.max(-1, Math.min(1, y)); },
  };
}());
