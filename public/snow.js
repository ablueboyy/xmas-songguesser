/* Falling snow behind both pages. Light enough for a phone: a few dozen dots,
   nothing drawn while the tab is hidden, off for reduced motion. */
(() => {
  if(matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cv = document.createElement('canvas');
  cv.id = 'snow';
  document.body.prepend(cv);
  const c = cv.getContext('2d');
  let w, h, flakes;
  const size = () => {
    w = cv.width = innerWidth; h = cv.height = innerHeight;
    const unit = Math.max(1, h / 900);
    flakes = Array.from({ length: Math.min(110, Math.round(w / 14) + 12) }, () => {
      const near = Math.random();
      return { x: Math.random() * w, y: Math.random() * h, r: (1 + near * 2.2) * unit,
        v: (18 + near * 34) * unit, sway: Math.random() * 6.3, a: .2 + near * .45 };
    });
  };
  size();
  // phones fire resize when the keyboard opens; only a new width matters
  addEventListener('resize', () => { if(innerWidth !== w) size(); });
  let last = performance.now();
  const frame = now => {
    const dt = Math.min(.1, (now - last) / 1000);
    last = now;
    c.clearRect(0, 0, w, h);
    c.fillStyle = '#FFF';
    for(const f of flakes){
      f.y += f.v * dt; f.sway += dt * .8; f.x += Math.sin(f.sway) * 10 * dt;
      if(f.y > h + 5){ f.y = -5; f.x = Math.random() * w; }
      c.globalAlpha = f.a;
      c.beginPath(); c.arc(f.x, f.y, f.r, 0, 6.3); c.fill();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})();
