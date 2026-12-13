// A monster that moves: it looks at the pointer, breathes, blinks, and laughs when pressed (or when told to).
// Written for Token Monster from the motion's description; the same engine as the website's demo, as a module.
// The rig (parts, places, pivots, clips, roles) is data in rigs/<name>.js; this file knows roles, not part names.
//
//   const monster = await mountMonster(element, rig, new URL('./rigs/', import.meta.url))
//   monster.laugh(1.2)
//
// The element gets a canvas and the class tm-ready once every part has loaded; if anything fails the promise
// rejects and the element is left as it was, so the still picture behind it stays.
// It draws 30 times a second while something happens (the pointer moves, a blink, a laugh), about 10 times a second
// while it only breathes and sways, and not at all while the window is hidden, out of view or out of focus.

// How far things move, in rig units and degrees. A rig may override any of these under "motion".
var MOTION = {
  bodyTurn: 2.4,        // body tilt at full look to a side
  bodyShift: [7, 4],    // body slide with the look
  faceShift: [17, 11],  // extra slide of eyes and mouth over the body: the head turn
  cheekShift: 0.7,      // cheeks move this share of the face's slide
  pupilShift: [8, 6],   // pupils inside the eyes
  earShift: [-6, -3],   // ears sit further back, so they go the other way
  armShare: 0.3,        // arms follow this share of the body
  breath: 0.012,        // body grows and shrinks by this share
  pressTilt: -5,        // lean while laughing
  pressShake: 1.6,      // laugh shake
  earWiggle: 9,         // ear swing while laughing
  blushScale: 1.1
};

var FRAME_MS = 1000 / 30;
var CALM_MS = 100; // between frames while it only breathes and sways: the steps are under a pixel

var reduced = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smooth(v) { v = clamp(v, 0, 1); return v * v * (3 - 2 * v); }
function rad(deg) { return deg * Math.PI / 180; }

function loadImage(url) {
  return new Promise(function (resolve, reject) {
    var img = new Image();
    img.onload = function () { resolve(img); };
    img.onerror = function () { reject(new Error("part did not load: " + url)); };
    img.src = url;
  });
}

export const reducedMotion = function () { return reduced.matches; };

export function mountMonster(el, rigData, rigUrl) {
  return Promise.resolve(rigData).then(function (rigData) {
    var rig = Object.assign({}, rigData, { parts: rigData.parts.map(function (p) { return Object.assign({}, p); }) });
    var dir = new URL(rig.partsDir, rigUrl);
    var urls = {};
    rig.parts.forEach(function (p) { urls[p.file] = new URL(p.file, dir).href; });
    var files = Object.keys(urls);
    return Promise.all(files.map(function (f) { return loadImage(urls[f]); })).then(function (imgs) {
      var byFile = {};
      files.forEach(function (f, i) { byFile[f] = imgs[i]; });
      rig.parts.forEach(function (p) { p.img = byFile[p.file]; });
      return start(el, rig);
    });
  });
}

function start(el, rig) {
  var canvas = document.createElement("canvas");
  var ctx = canvas.getContext("2d");
  var scratch = document.createElement("canvas");
  var sctx = scratch.getContext("2d");
  if (!ctx || !sctx) throw new Error("no canvas");
  canvas.setAttribute("aria-hidden", "true");
  el.appendChild(canvas);

  var m = Object.assign({}, MOTION, rig.motion || {});
  var view = rig.view;
  var parts = rig.parts.slice().sort(function (a, b) { return a.z - b.z; });
  var kids = {}; // clip part id -> the parts seen only inside it
  parts.forEach(function (p) { if (p.clipBy) (kids[p.clipBy] = kids[p.clipBy] || []).push(p); });
  var faceX = 0, faceY = 0, n = 0; // where the monster's face is, to tell which way the pointer lies
  parts.forEach(function (p) { if (p.role === "eye") { faceX += p.pivot[0]; faceY += p.pivot[1]; n++; } });
  faceX = n ? faceX / n : view[0] + view[2] / 2;
  faceY = n ? faceY / n : view[1] + view[3] / 2;

  var px = 1; // canvas pixels per rig unit
  var s = { lx: 0, ly: 0, tx: 0, ty: 0, press: 0, bounce: 0, bounceV: 0, blink: 0, held: false, heldAt: -10, t: 0 };
  var nextBlink = 1.5, blinkAt = -1, lastSeen = -10, last = 0, frame = 0, rest = 0, visible = true, laughUntil = -1;
  var calm = false; // the frame being waited for is a slow one

  function resize() {
    var w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (cw === canvas.width && ch === canvas.height) return;
    // Setting the size wipes the canvas, so draw at once instead of leaving it empty until the next frame.
    canvas.width = cw;
    canvas.height = ch;
    px = Math.min(cw / view[2], ch / view[3]);
    draw();
  }

  function base(c) {
    // Rig units, with the view centred in the canvas.
    c.setTransform(px, 0, 0, px, (canvas.width - view[2] * px) / 2 - view[0] * px, (canvas.height - view[3] * px) / 2 - view[1] * px);
  }

  // The round body's lean, slide and breath; `share` below 1 gives a part less of it.
  function body(share) {
    var breath = Math.sin(s.t * 1.9) * m.breath;
    var squash = s.bounce * 0.05;
    var turn = s.lx * m.bodyTurn + s.press * (m.pressTilt + Math.sin(s.t * 17) * m.pressShake);
    var g = rig.ground, b = rig.bodyPivot;
    ctx.translate(s.lx * m.bodyShift[0] * share, s.ly * m.bodyShift[1] * share);
    ctx.translate(g[0], g[1]);
    ctx.scale(1 + (squash - breath * 0.4) * share, 1 + (breath - squash) * share);
    ctx.translate(-g[0], -g[1]);
    ctx.translate(b[0], b[1]);
    ctx.rotate(rad(turn * share));
    ctx.translate(-b[0], -b[1]);
  }

  function about(p, angle, sx, sy) {
    ctx.translate(p.pivot[0], p.pivot[1]);
    if (angle) ctx.rotate(rad(angle));
    ctx.scale(sx, sy);
    ctx.translate(-p.pivot[0], -p.pivot[1]);
  }

  // A clip part with the parts seen only inside it, drawn on the side first.
  function drawClipped(p, offset) {
    var pad = 2;
    var w = Math.ceil(p.w * px) + pad * 2, h = Math.ceil(p.h * px) + pad * 2;
    if (scratch.width < w) scratch.width = w;
    if (scratch.height < h) scratch.height = h;
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, scratch.width, scratch.height);
    sctx.setTransform(px, 0, 0, px, pad - p.x * px, pad - p.y * px);
    sctx.drawImage(p.img, p.x, p.y, p.w, p.h);
    sctx.globalCompositeOperation = "source-atop";
    kids[p.id].forEach(function (k) {
      var o = offset(k);
      sctx.drawImage(k.img, k.x + o[0], k.y + o[1], k.w, k.h);
    });
    ctx.drawImage(scratch, 0, 0, w, h, p.x - pad / px, p.y - pad / px, w / px, h / px);
  }

  function draw() {
    var closed = Math.max(s.blink, smooth(s.press * 1.6));
    var open = smooth(s.press);
    var fx = s.lx * m.faceShift[0], fy = s.ly * m.faceShift[1];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.clipBy) continue; // drawn with its clip part
      ctx.globalAlpha = 1;
      base(ctx);
      switch (p.role) {
        case "leg":
          break; // feet stay put
        case "arm":
          body(m.armShare);
          break;
        case "body":
          body(1);
          break;
        case "ear":
          body(1);
          ctx.translate(s.lx * m.earShift[0], s.ly * m.earShift[1]);
          about(p, p.side * (Math.sin(s.t * 21) * m.earWiggle * s.press + s.bounce * 6), 1, 1);
          break;
        case "cheek":
          body(1);
          ctx.translate(fx * m.cheekShift, fy * m.cheekShift);
          break;
        case "blush":
          if (open <= 0.01) continue;
          body(1);
          ctx.translate(fx * m.cheekShift, fy * m.cheekShift);
          about(p, 0, 1 + (m.blushScale - 1) * open, 1 + (m.blushScale - 1) * open);
          ctx.globalAlpha = open;
          break;
        case "eye":
          if (closed >= 0.6) continue;
          body(1);
          ctx.translate(fx, fy);
          about(p, 0, 1, 1 - closed / 0.6 * 0.85);
          break;
        case "eyeClosed":
          if (closed < 0.6) continue;
          body(1);
          ctx.translate(fx, fy);
          break;
        case "mouthClosed":
          if (open >= 0.35) continue;
          body(1);
          ctx.translate(fx, fy);
          ctx.globalAlpha = 1 - open / 0.35;
          break;
        case "mouthOpen":
          if (open <= 0.01) continue;
          body(1);
          ctx.translate(fx, fy);
          about(p, 0, 0.8 + 0.2 * open, 0.2 + 0.8 * open + Math.sin(s.t * 17) * 0.03 * s.press);
          ctx.globalAlpha = smooth(open / 0.35);
          break;
        default:
          body(1);
          ctx.translate(fx, fy);
      }
      if (kids[p.id]) drawClipped(p, offsetOf);
      else ctx.drawImage(p.img, p.x, p.y, p.w, p.h);
    }
    ctx.globalAlpha = 1;
  }

  // How far a part inside a clip slides from its place.
  function offsetOf(k) {
    if (k.role === "pupil") return [s.lx * m.pupilShift[0], s.ly * m.pupilShift[1]];
    if (k.role === "glint") return [s.lx * m.pupilShift[0] * 0.6, s.ly * m.pupilShift[1] * 0.6];
    return [0, 0];
  }

  function tick(now) {
    frame = 0;
    if (now - last < FRAME_MS - 2) return run(true); // the display is faster than the monster needs
    var dt = Math.min((now - last) / 1000, calm ? 0.15 : 0.05);
    last = now;
    s.t += dt;
    // With no pointer for a while the monster looks ahead again and sways a little.
    var idle = s.t - lastSeen > 2.5;
    var tx = idle ? Math.sin(s.t * 0.7) * 0.18 : s.tx, ty = idle ? Math.sin(s.t * 0.45) * 0.1 : s.ty;
    var ease = 1 - Math.exp(-dt * (idle ? 2.5 : 9));
    s.lx += (tx - s.lx) * ease;
    s.ly += (ty - s.ly) * ease;
    // A press lasts at least long enough to be seen, so a tap gets a laugh too.
    var want = s.held || s.t - s.heldAt < 0.7 || s.t < laughUntil ? 1 : 0;
    s.press += (want - s.press) * (1 - Math.exp(-dt * (want ? 16 : 7)));
    s.bounceV += ((want - s.bounce) * 260 - s.bounceV * 14) * dt; // a soft spring: squash, then settle
    s.bounce += s.bounceV * dt;
    if (blinkAt < 0 && s.t > nextBlink) blinkAt = s.t;
    if (blinkAt >= 0) {
      var b = (s.t - blinkAt) / 0.22;
      s.blink = b >= 1 ? 0 : Math.sin(b * Math.PI);
      if (b >= 1) { blinkAt = -1; nextBlink = s.t + 2.2 + Math.random() * 4; }
    }
    draw();
    // Smooth while it follows the pointer (and turns back after it), blinks, laughs or settles; slow otherwise.
    calm = s.t - lastSeen > 4 && !want && s.press < 0.01 && Math.abs(s.bounce) < 0.01 && Math.abs(s.bounceV) < 0.05 && blinkAt < 0;
    run(true);
  }

  // Asleep when nobody can see it: hidden window, scrolled or switched away, or the window out of focus
  // with no pointer over it lately.
  function run(keepClock) {
    if (keepClock !== true && rest) { // something happened during a slow wait: draw now
      clearTimeout(rest);
      rest = 0;
      calm = false;
    }
    if (frame || rest || reduced.matches || !visible || document.hidden || !el.isConnected) return;
    if (!document.hasFocus() && s.t - lastSeen > 3) return;
    if (keepClock !== true) {
      last = performance.now() - FRAME_MS;
      calm = false;
    }
    if (calm) rest = setTimeout(function () { rest = 0; frame = requestAnimationFrame(tick); }, CALM_MS - 1000 / 60);
    else frame = requestAnimationFrame(tick);
  }

  function look(e) {
    var r = el.getBoundingClientRect();
    if (!r.width) return;
    var k = r.width / view[2];
    var cx = r.left + (faceX - view[0]) * k, cy = r.top + (r.height - view[3] * k) / 2 + (faceY - view[1]) * k;
    s.tx = clamp((e.clientX - cx) / (r.width * 0.75), -1, 1);
    s.ty = clamp((e.clientY - cy) / (r.height * 0.75), -1, 1);
    lastSeen = s.t;
    run();
  }
  function down(e) { if (e.button) return; s.held = true; s.heldAt = s.t; look(e); }
  function up() { if (s.held) { s.held = false; s.heldAt = Math.max(s.heldAt, s.t - 0.45); } }
  function key(e) {
    if (e.key !== " " && e.key !== "Enter") return;
    if (e.type === "keydown") { if (e.key === " ") e.preventDefault(); s.held = true; s.heldAt = s.t; run(); }
    else up();
  }

  // All passive: nothing here may hold up a scroll. A touch that turns into a scroll
  // arrives as pointercancel and ends the laugh.
  var passive = { passive: true };
  window.addEventListener("pointermove", look, passive);
  el.addEventListener("pointerdown", down, passive);
  window.addEventListener("pointerup", up, passive);
  window.addEventListener("pointercancel", up, passive);
  window.addEventListener("blur", up, passive);
  el.addEventListener("keydown", key);
  el.addEventListener("keyup", key);
  document.addEventListener("visibilitychange", run);
  window.addEventListener("focus", run, passive);
  if (window.IntersectionObserver) {
    new IntersectionObserver(function (entries) {
      visible = entries[entries.length - 1].isIntersecting;
      run();
    }).observe(el);
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(el);
  else window.addEventListener("resize", resize, passive);
  var onReduce = function () {
    if (reduced.matches) { // a still picture: looking ahead, mouth shut
      cancelAnimationFrame(frame);
      clearTimeout(rest);
      frame = rest = 0;
      s.lx = s.ly = s.press = s.bounce = s.bounceV = s.blink = 0;
      s.held = false;
      draw();
    } else run();
  };
  if (reduced.addEventListener) reduced.addEventListener("change", onReduce);

  resize();
  draw();
  el.classList.add("tm-ready");
  run();
  return {
    /** Laughs for this many seconds, as if pressed. Asleep, it laughs when it is next seen. */
    laugh: function (seconds) { if (!reduced.matches) { laughUntil = s.t + seconds; run(); } },
    /** Call after putting the element back into the page. */
    wake: function () { resize(); run(); }
  };
}
