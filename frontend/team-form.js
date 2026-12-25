// The lead, as you see them: a shape with eyes that shows, without a word,
// whether they are free, at work or away.
(function () {
  const FORM = '#ff9ccb';
  const EYE = '#14110f';
  const MOOD = { // energy, speed, turning
    idle: [0.35, 0.6, 0.03], working: [1, 2.6, 0.5], background: [0.6, 1.3, 0.16], away: [0.1, 0.25, 0],
  };
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const look = { x: 0, y: 0 };

  const NS = 'http://www.w3.org/2000/svg';
  const node = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  class Form {
    constructor() {
      this.svg = node('svg', { viewBox: '-110 -110 220 220', 'aria-hidden': 'true' });
      this.body = node('path', { fill: FORM });
      this.eyes = [node('ellipse', { fill: EYE }), node('ellipse', { fill: EYE })];
      this.svg.append(this.body, ...this.eyes);
      this.t = Math.random() * 50;
      this.turn = 0;
      this.now = [...MOOD.idle];
      this.gx = 0; this.gy = 0; this.lid = 1; this.nap = 0;
      this.blink = 1 + Math.random() * 4;
      this.mood = 'idle';
      this.step(0);
    }

    step(dt) {
      const goal = MOOD[this.mood] || MOOD.idle;
      const ease = dt ? 1 - Math.exp(-dt * 3) : 1;
      this.now = this.now.map((v, i) => v + (goal[i] - v) * ease);
      const [energy, speed, turning] = this.now;
      this.t += dt * speed;
      this.turn += dt * turning;
      const { t } = this;
      const pts = [];
      const N = 60;
      this.nap += ((this.mood === 'away' ? 1 : 0) - this.nap) * ease;
      for (let i = 0; i < N; i++) {
        const th = (i / N) * Math.PI * 2;
        const r = 80 * (1 + 0.085 * Math.cos(6 * (th + this.turn)) + energy * (0.05 * Math.sin(2 * th + t) + 0.045 * Math.sin(3 * th - t * 1.3) + 0.02 * Math.sin(5 * th + t * 2.1)));
        pts.push([r * Math.cos(th) * (1 + 0.1 * this.nap), r * Math.sin(th) * (1 - 0.38 * this.nap) + 30 * this.nap]);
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
        e.setAttribute('cy', (-8 + this.gy * 14 + 34 * this.nap).toFixed(1));
        e.setAttribute('rx', 7.5);
        e.setAttribute('ry', (12 * this.lid).toFixed(1));
      });
    }
  }

  const form = new Form();
  let going = false;
  let last = 0;
  function frame(ms) {
    if (still.matches) { going = false; form.step(0); return; }
    const dt = Math.min(0.1, (ms - last) / 1000);
    if (dt > 0.03) { last = ms; form.step(dt); } // 30 a second is plenty
    requestAnimationFrame(frame);
  }
  function run() {
    if (going) return;
    going = true;
    requestAnimationFrame(frame);
  }
  still.addEventListener('change', run);
  run();

  window.Figure = {
    figure: form.svg,
    mood: (mood) => { if (form.mood !== mood) { form.mood = mood; run(); } },
    // Where the eyes go: -1…1 from the middle of the page.
    look: (x, y) => { look.x = Math.max(-1, Math.min(1, x)); look.y = Math.max(-1, Math.min(1, y)); },
  };
}());
