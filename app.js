// Smart camera: names objects and brands (things-worker.js) and the faces you have added (face-api).
import { THING_NAMES, FINE_NAMES, FINER, NO_BRAND, PERSON } from './names.js';
import { BRANDS } from './brands.js';
import { TYPES } from './types.js';

const $ = id => document.getElementById(id);
const video = $('video'), still = $('still'), overlay = $('overlay'), pen = overlay.getContext('2d');
const FACE_LIMIT = 0.5;      // largest face distance that still counts as the same person
const FACE_GAP = 0.04;       // the best match must beat the next person by this much
const THING_LIMIT = 0.87;    // how alike two fingerprints must be to count as the same taught thing
const PRINT = 768;           // numbers in a fingerprint
let totalBytes = 35.7e6;     // a first guess; grows if the graphics files are the ones needed
const MORE_BYTES = 90.3e6;   // what follows in the background: exact names, brands, reading, faces

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
};

let people = store.get('smartcam.people', []);     // [{id, name, thumb, faces:[[128 numbers]]}]
let things = store.get('smartcam.things', []);     // [{id, name, thumb, prints:[text]}], taught by the person
let tracks = [], nextId = 1, stream = null, facing = 'environment', mirror = false;
let mode = 'start', ready = null, worker = null, job = 0, naming = null, sample = null, saver = null;
let sightings = store.get('smartcam.seen', {});     // where each taught thing was last seen: { id: { at, place, pic } }
let session = 0, sceneText = '', spot = null, talk = false, aim = null;
let smart = null, facesUp = null, smartOn = false, facesOn = false;     // the background half: promises, and whether they are in

const setMode = m => {
  mode = m; document.body.dataset.mode = m;
  $('start').hidden = m !== 'start'; $('stage').hidden = m === 'start';
  $('btnFlip').hidden = $('btnPick').hidden = m !== 'live'; $('talkRow').hidden = !window.speechSynthesis;
  $('btnExit').hidden = !stream; $('ask').hidden = true; spot = aim = guess = null;
};
let toastTimer;
function toast(text, ms = 3500) {
  $('toast').textContent = text; $('toast').classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('on'), ms);
}

/* ---------- loading the models ---------- */

let gotBytes = 0, moreBytes = 0;
// The ring round the big button fills up: first for the camera itself, then for the background half.
function progress(n) {
  gotBytes += n;
  $('btnShutter').style.setProperty('--p', Math.min(1, gotBytes / totalBytes));
  list();
}
function moreProgress(n) {
  moreBytes += n;
  if (ready && !$('stage').classList.contains('waiting')) showMore();
}
function showMore() {
  const p = Math.min(1, moreBytes / MORE_BYTES), done = smartOn && facesOn;
  $('stage').classList.toggle('whole', done);
  $('btnShutter').style.setProperty('--p', done ? 0 : p);
  $('more').textContent = done ? '' : p < 0.99 ? `Brands, exact names and faces: ${Math.floor(p * 100)}%` : 'Brands, exact names and faces: almost there';
}
async function fetchCounted(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const parts = [];
  for (const r = res.body.getReader(); ;) {
    const { done, value } = await r.read();
    if (done) break;
    parts.push(value); moreProgress(value.length);
  }
  return new Blob(parts);
}
function loadScript(src) {
  return new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => no(new Error(`${src} did not load`));
    document.head.append(s);
  });
}
const waiting = new Map();
function ask(op, data = {}, transfer = []) {
  return new Promise((ok, no) => { waiting.set(++job, { ok, no }); worker.postMessage({ op, job, ...data }, transfer); });
}
async function loadThings(noGpu = false, oneCore = false) {
  worker?.terminate(); waiting.clear(); smartOn = false;
  worker = new Worker(new URL('./things-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'size') { totalBytes = data.n; return; }
    if (data.type === 'bytes') return progress(data.n);
    if (data.type === 'more') return moreProgress(data.n);
    const w = waiting.get(data.job); waiting.delete(data.job);
    if (data.type === 'done') w?.ok(data.result); else w?.no(new Error(data.message));
  };
  let result;
  try { result = await Promise.race([ask('init', { noGpu, oneCore }), new Promise((_, no) => { worker.onerror = e => no(new Error(e.message || 'The object finder did not start')); })]); }
  catch (e) { console.warn('Object finder:', e); await freshen(e).catch(() => {}); if (oneCore) throw e; return loadThings(true, true); }
  if (result.retry) return loadThings(true, oneCore);
}
// A damaged saved copy would fail its check for ever, so throw it away and fetch it afresh.
const freshen = async e => { if (/not the file/.test(e?.message) && window.caches) for (const k of await caches.keys()) if (k.startsWith('smart-camera-')) await caches.delete(k); };
// Exact names, brands and reading. If the connection drops it tries again by itself.
async function loadSmart() {
  const mine = worker;
  for (let wait = 4000; ; wait = Math.min(60000, wait * 2)) {
    try { await ask('fetchMore'); await ask('openMore'); smartOn = true; showMore(); return; }
    catch (e) { console.warn('Brands and exact names did not load yet:', e); if (worker !== mine) return; await freshen(e).catch(() => {}); $('more').textContent = 'Brands are waiting for a connection'; await nap(wait); }
  }
}
async function loadFacesKept() {
  for (let wait = 4000; ; wait = Math.min(60000, wait * 2)) {
    try { await loadFaces(); facesOn = true; showMore(); return; }
    catch (e) { console.warn('Faces did not load yet:', e); await nap(wait); }
  }
}
async function loadFaces() {
  const parts = ['ssd_mobilenetv1', 'face_landmark_68', 'face_recognition'];
  const files = new Map();
  await Promise.all([
    loadScript('lib/face-api.js').then(() => moreProgress(1333943)),
    ...parts.flatMap(p => [`${p}_model-weights_manifest.json`, `${p}_model.bin`]).map(async f => files.set(f, await fetchCounted('models/' + f))),
  ]);
  const { nets, tf, env } = faceapi;
  env.monkeyPatch({
    createCanvasElement: () => document.createElement('canvas'), createImageElement: () => document.createElement('img'),
    fetch: async url => new Response(files.get(String(url).split('/').pop())),
  });
  try { await tf.setBackend('webgl'); } catch { await tf.setBackend('cpu'); }
  await tf.ready();
  await Promise.all([nets.ssdMobilenetv1, nets.faceLandmark68Net, nets.faceRecognitionNet].map(n => n.loadFromUri('models')));
}
function load() {
  if (ready) return ready;
  $('stage').classList.add('waiting');
  ready = loadThings();
  ready.then(() => { $('stage').classList.remove('waiting'); listKey = ''; list(); showMore(); smart = loadSmart(); facesUp ??= loadFacesKept(); }, e => {
    ready = null; gotBytes = 0; worker?.terminate(); worker = null;
    $('stage').classList.remove('waiting');
    console.warn(e); toast('It could not finish getting ready. Check your connection and start again.', 12000); if (mode === 'live') close();
  });
  return ready;
}

/* ---------- finding things ---------- */

const WHOLE = [0, 0, 1, 1];
async function findThings(source, parts, looks = [], careful = false, area = WHOLE, want = null) {
  const bitmap = await createImageBitmap(source);
  return ask('find', { bitmap, parts, area, looks, careful, want }, [bitmap]);
}
async function lookAt(source, looks) {
  const bitmap = await createImageBitmap(source);
  return ask('look', { bitmap, looks }, [bitmap]);
}
// Four overlapping close-ups of an area, for things too small to make out in the full view.
const closeUps = ([x, y, w, h]) => [[0, 0], [0.4, 0.4], [0.4, 0], [0, 0.4]].map(([a, b]) => [x + a * w, y + b * h, w * 0.6, h * 0.6]);

const faceOptions = () => new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4, maxResults: 15 });
async function findFaces(source, withNames) {
  const { width: w, height: h } = source;
  let task = faceapi.detectAllFaces(source, faceOptions());
  if (withNames) task = task.withFaceLandmarks().withFaceDescriptors();
  return (await task).map(r => {
    const d = r.detection || r, b = d.box;
    return { name: 'face', score: d.score, box: [b.x / w, b.y / h, b.width / w, b.height / h], face: r.descriptor };
  });
}

const iou = (a, b) => {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  return w * h / (a[2] * a[3] + b[2] * b[3] - w * h);
};
const inside = (small, big) => {
  const x = small[0] + small[2] / 2, y = small[1] + small[3] / 2;
  return x > big[0] && x < big[0] + big[2] && y > big[1] && y < big[1] + big[3];
};
const minScore = () => 0.65 - $('sens').value / 100 * 0.45;

// One object can come back twice, under two names or from two close-ups; keep the surer one.
function tidy(found) {
  const keep = [];
  for (const f of found.filter(f => f.score >= (hunt?.classes.has(f.name) || hunt?.parents?.has(f.name) ? 0.3 : minScore())).sort((a, b) => b.score - a.score))
    if (!keep.some(k => iou(k.box, f.box) > (k.name === f.name ? 0.45 : 0.75))) keep.push(f);
  return keep;
}
const within = (b, p) => b[0] >= p[0] - 0.01 && b[1] >= p[1] - 0.01 && b[0] + b[2] <= p[0] + p[2] + 0.01 && b[1] + b[3] <= p[1] + p[3] + 0.01;
const outside = ([x, y, w, h]) => x + w / 2 < 0 || x + w / 2 > 1 || y + h / 2 < 0 || y + h / 2 > 1;
const newTrack = (kind, f, hits) => ({ id: nextId++, kind, name: f.name, box: f.box, at: [...f.box], score: f.score, hits, missed: 0, tally: { [f.name]: f.score }, wide: !f.zoom, near: f.near,
  votes: [], faces: [], who: null, looks: 0, lookedAt: 0, readAt: 0, print: null, better: null, exact: null, maybe: [], brand: null, hunch: null, words: null, mine: null, called: null });

// Joins this pass to what was already there. The name is a running vote, so one odd frame does not change it.
function update(kind, found, instant, wide = true, zoom = []) {
  const free = new Set(tracks.filter(t => t.kind === kind));
  for (const f of found) {
    let best = null, top = 0;
    for (const t of free) {
      const s = iou(t.box, f.box);
      if (s > (t.name === f.name ? 0.25 : 0.6) && s > top) { top = s; best = t; }
    }
    if (best) {
      free.delete(best);
      best.box = f.box; best.score = best.score * 0.7 + f.score * 0.3; best.hits++; best.missed = 0; best.near = f.near; if (!f.zoom) best.wide = true;
      for (const k in best.tally) best.tally[k] *= 0.85;
      best.tally[f.name] = (best.tally[f.name] || 0) + f.score;
      const won = Object.entries(best.tally).sort((a, b) => b[1] - a[1])[0][0], lead = isNaN(won) ? won : +won;
      if (lead !== best.name) { best.name = lead; best.print = best.better = best.exact = null; best.looks = 0; }
    } else tracks.push(best = newTrack(kind, f, instant ? 9 : 1));
    if (f.face) recognise(best, f.face, instant);
  }
  // Something is only missed if this pass looked where it should have been.
  for (const t of free) if (outside(t.box) || (t.wide ? wide : zoom.some(p => within(t.box, p)))) t.missed++;
  tracks = tracks.filter(t => t.kind !== kind || t.missed < (t.hits > 3 ? 5 : 2));
}

/* ---------- exact names, brands, and things the person has taught ---------- */

const pack = print => { const top = Math.max(...print.map(Math.abs)); return btoa(String.fromCharCode(...Array.from(print, v => Math.round(v / top * 127) + 128))); };
const unpacked = new Map();
function unpack(text) {
  let v = unpacked.get(text);
  if (!v) {
    v = Float32Array.from(atob(text), c => c.charCodeAt(0) - 128);
    const n = Math.hypot(...v); v = v.map(x => x / n); unpacked.set(text, v);
  }
  return v;
}
function whatIs(print) {
  const ranked = things.map(t => ({ t, s: Math.max(-1, ...t.prints.map(unpack).filter(p => p.length === PRINT).map(p => p.reduce((a, v, i) => a + v * print[i], 0))) })).sort((a, b) => b.s - a.s);
  if (!ranked.length || ranked[0].s < THING_LIMIT || (ranked[1] && ranked[0].s - ranked[1].s < 0.04)) return null;
  return { id: ranked[0].t.id, s: ranked[0].s };
}
function learn(seen, instant) {
  for (const { id, print, name, exact, maybe, brand, words } of seen) {
    const t = tracks.find(t => t.id === id);
    if (!t) continue;
    t.print = print; t.better = name; t.exact = exact; t.studied ||= instant; t.maybe = maybe; t.looks++; t.lookedAt = performance.now();
    if (words) t.words = words;
    // Print is believed at once. A logo seen live has to be seen twice.
    if (brand?.how === 'print' || (brand && (instant || t.hunch === brand.name) && t.brand?.how !== 'print')) t.brand = brand;
    else if (!brand && t.brand?.how === 'logo' && !t.hunch) t.brand = null;
    t.hunch = brand?.name || null;
    if (things.length) {
      // One very close match is enough, unless something of the same kind is in view that it could be mixed up with.
      const hit = whatIs(print), alone = !tracks.some(o => o !== t && o.name === t.name);
      t.votes = [...t.votes, hit?.id].slice(-4);
      if (hit) t.alike = hit.s;
      const v = t.votes.find(v => v && t.votes.filter(x => x === v).length >= (instant || (alone && hit?.id === v && hit.s > 0.9) ? 1 : 2));
      t.mine = v || null;
    }
  }
  // Two look-alikes in view: only the closer match gets the taught name.
  const best = new Map();
  for (const t of tracks) if (t.mine && !(best.get(t.mine)?.alike >= t.alike)) best.set(t.mine, t);
  for (const t of tracks) if (t.mine && best.get(t.mine) !== t) t.mine = null;
}
const canRead = t => !NO_BRAND.has(t.better ?? t.name);
const asLook = (t, read) => ({ id: t.id, box: t.box, name: t.name, near: t.near, print: t.print, n: Math.min(t.looks, mode === 'still' ? 1 : 5), read });
// What is being aimed at gets two looks first, then whatever was examined least; settled things get another look every few seconds.
function toLook(n) {
  if (!smartOn) return [];
  const now = performance.now(), due = t => t.kind === 'thing' && t.hits > 1 && !t.missed && t.name !== PERSON && (t.looks < 3 || now - t.lookedAt > (t === aim ? 2500 : 6000));
  const first = t => t === aim && t.looks < 2;
  const looks = tracks.filter(due).sort((a, b) => first(b) - first(a) || Math.min(a.looks, 3) - Math.min(b.looks, 3) || a.lookedAt - b.lookedAt).slice(0, n).map(t => asLook(t));
  // Reading takes a moment, so only the thing being aimed at is read, and only when it is close enough.
  const t = aim;
  if (t?.kind === 'thing' && !t.missed && canRead(t) && t.name !== PERSON && now - aimedAt > 700 && now - t.readAt > (t.words?.length || t.brand ? 9000 : 4000) && Math.min(t.box[2] * video.videoWidth, t.box[3] * video.videoHeight) > 70) {
    t.readAt = now;
    return [asLook(t, true), ...looks.filter(l => l.id !== t.id)].slice(0, n);
  }
  return looks;
}

/* ---------- recognising faces ---------- */

function whoIs(face) {
  const ranked = people.map(p => ({ p, d: Math.min(...p.faces.map(f => faceapi.euclideanDistance(f, face))) })).sort((a, b) => a.d - b.d);
  if (!ranked.length || ranked[0].d > FACE_LIMIT) return null;
  if (ranked[1] && ranked[1].d - ranked[0].d < FACE_GAP) return null;
  return ranked[0].p.id;
}
// A live face needs two agreeing looks out of the last five, so names do not flicker.
function recognise(track, face, instant) {
  track.faces = [...track.faces, face].slice(-5);
  track.votes = [...track.votes, whoIs(face)].slice(-5);
  const tally = {};
  for (const v of track.votes) if (v) tally[v] = (tally[v] || 0) + 1;
  const [id, n] = Object.entries(tally).sort((a, b) => b[1] - a[1])[0] || [];
  track.who = n >= (instant ? 1 : 2) ? id : null;
}
function recheck() {
  for (const t of tracks) if (t.kind === 'face') {
    const faces = t.faces; t.faces = []; t.votes = [];
    faces.forEach(f => recognise(t, f, mode === 'still' || faces.length < 2));
  }
  list();
}

const nap = ms => new Promise(r => setTimeout(r, ms));
const grab = document.createElement('canvas');
function frame(max) {
  const k = Math.min(1, max / Math.max(video.videoWidth, video.videoHeight));
  grab.width = Math.round(video.videoWidth * k); grab.height = Math.round(video.videoHeight * k);
  grab.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, grab.width, grab.height);
  return grab;
}
const running = s => s === session && mode === 'live';
// A phone shows only the middle of a wide picture: search what is on screen, at full detail.
function visible() {
  const g = geometry(), x = Math.max(0, -g.x / g.w), y = Math.max(0, -g.y / g.h), w = Math.min(1, g.vw / g.w), h = Math.min(1, g.vh / g.h);
  return w * h > 0.8 ? WHOLE : [x, y, w, h];
}
// When the finder has no word for what is in the middle, name it from the 2,600 names and 958 brands instead.
let guess = null, hunch = null, guessAt = 0, guessRead = 0, emptySince = 0;
function toGuess(area) {
  const now = performance.now();
  if (aim || !smartOn || hunt) { emptySince = 0; guess = hunch = null; return null; }
  emptySince ||= now;
  if (now - emptySince < 500 || now - guessAt < 350) return null;
  guessAt = now;
  const g = geometry(), side = Math.min(g.vw, g.vh - g.above - g.below) * 0.62, w = side / g.w, h = side / g.h, x = (g.vw / 2 - g.x) / g.w, y = ((g.above + g.vh - g.below) / 2 - g.y) / g.h;
  const read = now - guessRead > 2500;
  if (read) guessRead = now;
  return { id: 0, any: true, read, box: [Math.max(0, x - w / 2), Math.max(0, y - h / 2), w, h] };
}
function takeGuess(look, seen) {
  if (aim || !seen || hunt) return;
  // A name is said when two looks in a row agree, or one is very clear. Printed brands are believed at once and kept while looking.
  const name = seen.clear ? seen.exact : null, agreed = name && (name === hunch || seen.sure > 0.15), print = seen.brand?.how === 'print' ? seen.brand : null, now = performance.now();
  hunch = name;
  if (guess && now - guess.seenAt > 4000) guess = null;
  if (!agreed && !print) return;
  guess ??= newTrack('guess', { name: 'Something', box: look.box, score: 1 }, 9);
  if (agreed) guess.name = guess.exact = name;
  if (print || (seen.brand && !guess.brand)) guess.brand = print || seen.brand;
  if (seen.words) guess.words = seen.words;
  guess.seenAt = now; guess.box = look.box;
}
async function thingLoop(s) {
  let cost = 200, fails = 0;
  for (let n = 0; running(s); n++) {
    if (video.readyState < 2 || document.hidden) { await nap(150); continue; }
    const t = performance.now(), area = visible(), zoom = closeUps(area)[n % 4];
    // Quick devices do the full view and a close-up every time; slower ones take turns.
    const wide = cost < 160 || n % 3 < 2, close = cost < 160 || !wide, middleLook = toGuess(area);
    const looks = middleLook ? [middleLook] : cost < 160 ? toLook(2) : n % 2 || aim?.looks < 3 ? toLook(1) : [];
    try {
      follow();
      const from = [...drift], { found, seen, spot } = await findThings(video, [...(wide ? [area] : []), ...(close ? [zoom] : [])], looks, false, area, toSeek(area, n));
      if (!running(s)) return;
      // The camera has moved on while this picture was studied: move the answers along with it.
      follow();
      const dx = drift[0] - from[0], dy = drift[1] - from[1], along = ([x, y, w, h]) => [x + dx, y + dy, w, h];
      const all = found.flatMap(({ part, found }) => found.map(f => ({ ...f, box: along(f.box), zoom: part[2] < area[2] - 0.001 })));
      update('thing', tidy(all), false, wide, close ? [along(zoom)] : []); learn(seen);
      if (middleLook) takeGuess(middleLook, seen.find(v => v.id === 0));
      sought(spot && along(spot)); noteSightings(); list(); fails = 0;
      if (smartOn && performance.now() - placeAt > (place ? 5000 : 2500)) { placeAt = performance.now(); takePlace(await whereAmI(video, area), 0.5); }
    } catch (e) {
      console.warn('Object pass failed', e);
      // The graphics chip can drop out, for example after the phone sleeps: carry on with the processor.
      if (++fails === 3) await loadThings(true).then(() => { smart = loadSmart(); }).catch(console.warn); else await nap(500);
    }
    const took = performance.now() - t;
    cost = cost * 0.8 + took * 0.2;
    await nap(Math.max(15, 60 - took));
  }
}

/* ---------- keeping names on things while the phone moves ---------- */

// Compares each camera frame, at thumbnail size, with one held from a moment ago, to see how far the view has slid.
// Holding on to one frame until the view has clearly moved keeps small errors from adding up.
const TINY_W = 96, tiny = document.createElement('canvas'), sight = tiny.getContext('2d', { willReadFrequently: true });
let drift = [0, 0], held = null, frameTime = -1;
function follow() {
  if (video.readyState < 2 || video.currentTime === frameTime) return;
  frameTime = video.currentTime;
  const W = TINY_W, H = Math.max(24, Math.round(W * video.videoHeight / video.videoWidth / 2) * 2);
  if (tiny.width !== W || tiny.height !== H) { tiny.width = W; tiny.height = H; held = null; }
  sight.drawImage(video, 0, 0, W, H);
  const [x, y] = moved(shades(sight.getImageData(0, 0, W, H).data, W, H));
  if (!x && !y) return;
  const dx = x / W, dy = y / H;
  drift[0] += dx; drift[1] += dy;
  const move = b => { b[0] += dx; b[1] += dy; };
  for (const t of guess ? [...tracks, guess] : tracks) { move(t.box); move(t.at); }
  if (hunt?.box) move(hunt.box);
}
// How far the view slid since the last frame, in thumbnail dots.
function moved(now) {
  if (!held) { held = { frame: now, at: [0, 0], speed: [0, 0] }; return [0, 0]; }
  const { at, speed } = held, to = slide(held.frame, now, [at[0] + speed[0], at[1] + speed[1]]);
  if (!to) { held = null; return moved(now); }               // a new view altogether
  const step = [to[0] - at[0], to[1] - at[1]];
  if (Math.hypot(...step) < 0.08) return [0, 0];              // camera noise
  held = Math.hypot(...to) > 5 ? { frame: now, at: [0, 0], speed: step } : { frame: held.frame, at: to, speed: step };
  return step;
}
// Brightness at full and half size.
function shades(d, W, H) {
  const full = new Uint8Array(W * H), half = new Uint8Array(W * H / 4);
  for (let i = 0, j = 0; j < full.length; i += 4, j++) full[j] = (d[i] * 77 + d[i + 1] * 151 + d[i + 2] * 28) >> 8;
  for (let y = 0; y < H / 2; y++) for (let x = 0; x < W / 2; x++) { const p = 2 * y * W + 2 * x; half[y * W / 2 + x] = (full[p] + full[p + 1] + full[p + W] + full[p + W + 1]) >> 2; }
  return { full, half, W, H };
}
// How badly two frames agree when one is slid by dx, dy. Differences are capped, so something moving by itself counts for little.
function miss(p, q, W, H, dx, dy) {
  let sum = 0;
  const x0 = Math.max(0, dx), x1 = Math.min(W, W + dx), y0 = Math.max(0, dy), y1 = Math.min(H, H + dy);
  for (let y = y0; y < y1; y++) for (let x = x0, i = y * W + x0, j = (y - dy) * W + x0 - dx; x < x1; x++, i++, j++) { const d = q[i] - p[j], e = d < 0 ? -d : d; sum += e > 36 ? 36 : e; }
  return sum / ((x1 - x0) * (y1 - y0));
}
// The slide that makes two frames agree best, or null when nothing does. start: a guess to begin from.
function slide(a, b, start) {
  const { W, H } = a, known = new Map(), most = [W / 2 - 8, H / 2 - 8];
  const at = (x, y) => { if (Math.abs(x) > most[0] || Math.abs(y) > most[1]) return 99; const k = x * 999 + y; if (!known.has(k)) known.set(k, miss(a.full, b.full, W, H, x, y)); return known.get(k); };
  // Walk downhill to the nearest best fit.
  const walk = (x, y) => {
    for (let n = 0; n < 24; n++) {
      let bx = x, by = y, low = at(x, y);
      for (const [i, j] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (at(x + i, y + j) < low) { low = at(x + i, y + j); bx = x + i; by = y + j; }
      if (bx === x && by === y) return [low, x, y];
      x = bx; y = by;
    }
    return [at(x, y), x, y];
  };
  let [low, x, y] = walk(Math.round(start[0]), Math.round(start[1]));
  if (low > 5) {
    // Not convincing: search everywhere nearby at half size, then settle at full size.
    let top = 99, cx = 0, cy = 0;
    for (let j = -8; j <= 8; j++) for (let i = -8; i <= 8; i++) { const m = miss(a.half, b.half, W / 2, H / 2, i, j) + 0.02 * (Math.abs(i) + Math.abs(j)); if (m < top) { top = m; cx = i; cy = j; } }
    const again = walk(cx * 2, cy * 2);
    if (again[0] < low) [low, x, y] = again;
    if (low > 16) return null;
  }
  // A little finer than one dot, from how quickly it gets worse on either side.
  const fine = (l, m, r) => { const k = Math.max(l, r) - m; return k > 0.01 ? Math.max(-0.5, Math.min(0.5, (l - r) / (2 * k))) : 0; };
  return [x + fine(at(x - 1, y), low, at(x + 1, y)), y + fine(at(x, y - 1), low, at(x, y + 1))];
}

/* ---------- what kind of place this is ---------- */

let place = '', placeAt = 0, fit = null;
async function whereAmI(source, area = WHOLE) { const bitmap = await createImageBitmap(source); return ask('where', { bitmap, area }, [bitmap]); }
// share: how much this look counts against the ones before. A place is only named when it clearly beats the others.
function takePlace(now, share) {
  if (!now) return;
  if (!fit || share === 1) fit = now; else for (const k in now) fit[k] = fit[k] * (1 - share) + now[k] * share;
  const [[first, a], [, b]] = Object.entries(fit).sort((p, q) => q[1] - p[1]);
  const sure = first && a > 0.075 && a - b > 0.015, stays = place && a - fit[place] < 0.012 && fit[place] > 0.065;
  if (sure || !stays) place = sure ? first : '';
  showPlace();
}
function showPlace() {
  const p = $('place');
  p.classList.toggle('on', !!place && !hunt);
  if (place) p.textContent = place;
}

/* ---------- finding one thing the person asks for ---------- */

// hunt: { name, thing, who, classes, exact, brand, row, box, seenAt, found }
let hunt = null, seekStep = 0;
const wants = (() => {
  const all = [];
  THING_NAMES.forEach((name, i) => { if (i > PERSON) all.push({ name, classes: new Set([i]), row: i }); });
  const parents = new Map();
  for (const k in FINER) for (const i of FINER[k]) parents.set(i, [...(parents.get(i) || []), +k]);
  FINE_NAMES.forEach((name, i) => { if (!all.some(a => a.name.toLowerCase() === name.toLowerCase())) all.push({ name, classes: new Set(), parents: new Set(parents.get(i)), exact: name, row: THING_NAMES.length + i }); });
  // Exact types come after the brands' logos and products in the engine's list.
  let row = THING_NAMES.length + FINE_NAMES.length + 2 * BRANDS.length;
  const have = new Set(all.map(a => a.name.toLowerCase()));
  for (const { of, names, makes } of TYPES) for (const name of names || makes.flatMap(m => m[1])) { if (!have.has(name.toLowerCase())) { have.add(name.toLowerCase()); all.push({ name, classes: new Set(), parents: new Set(of), exact: name, row }); } row++; }
  BRANDS.forEach(name => all.push({ name: have.has(name.toLowerCase()) ? name + ' (brand)' : name, classes: new Set(), brand: name }));
  return all;
})();
const mine = () => [...things.map(t => ({ name: t.name, thing: t.id, classes: new Set(), own: true })), ...people.map(p => ({ name: p.name, who: p.id, classes: new Set(), own: true }))];
function matches(text) {
  const q = text.trim().toLowerCase().replace(/^(my|the|a|an)\s+/, '').replace(/(?<=\w{3})s$/, '');
  if (!q) return [...mine(), ...['Key', 'Phone', 'Glasses', 'Wallet', 'Remote', 'Headphones'].map(n => wants.find(w => w.name === n)).filter(Boolean)].slice(0, 10);
  const rank = n => { n = n.toLowerCase(); return n === q || n === q + 's' ? 0 : n.startsWith(q) ? 1 : n.includes(' ' + q) ? 2 : n.includes(q) ? 3 : 9; };
  return [...mine(), ...wants].map(w => [w, rank(w.name) - (w.own ? 0.5 : 0)]).filter(m => m[1] < 9).sort((a, b) => a[1] - b[1] || a[0].name.length - b[0].name.length).slice(0, 10).map(m => m[0]);
}
function startHunt(w) {
  $('findBox').close();
  hunt = { ...w, box: null, seenAt: 0, found: false }; seekStep = 0;
  $('stage').classList.add('hunting'); $('huntName').textContent = w.name; $('hunt').hidden = false; showPlace();
  aim = guess = null; listKey = ''; list();
}
function endHunt() { hunt = null; $('stage').classList.remove('hunting'); $('hunt').hidden = true; showPlace(); listKey = ''; list(); }
// Is this the thing being looked for?
function isWanted(t) {
  if (!hunt) return false;
  if (hunt.thing) return t.mine === hunt.thing;
  if (hunt.who) return t.who === hunt.who;
  if (hunt.brand) return t.brand?.name === hunt.brand;
  if (t.kind !== 'thing') return false;
  if (hunt.exact) return t.exact === hunt.exact;
  return hunt.classes.has(t.name) || hunt.classes.has(t.better);
}
// Spots across the view that are checked in turn, for things the finder itself has no word for.
function toSeek([x, y, w, h], n) {
  if (!hunt || !smartOn || hunt.thing || hunt.who || hunt.classes.size || tracks.some(t => isWanted(t) && !t.missed)) return null;
  const W = video.videoWidth, H = video.videoHeight, side = Math.min(w * W, h * H) * 0.55, sw = side / W, sh = side / H, cols = Math.max(2, Math.round(w / sw * 1.4)), rows = Math.max(2, Math.round(h / sh * 1.4)), all = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) all.push([x + (w - sw) * c / (cols - 1), y + (h - sh) * r / (rows - 1), sw, sh]);
  const spots = [0, 1].map(i => all[(seekStep + i * Math.ceil(all.length / 2)) % all.length]);
  seekStep++;
  return { row: hunt.row, brand: hunt.brand, spots, read: !!hunt.brand && n % 3 === 0 };
}
let huntSpot = null;
function sought(spot) {
  if (!hunt) return;
  const t = tracks.filter(t => isWanted(t) && t.hits > 1 && !t.missed).sort((a, b) => b.score - a.score)[0], now = performance.now();
  if (t) { hunt.box = [...t.box]; hunt.seenAt = now; tracks = tracks.filter(x => x !== huntSpot); }
  else if (spot) {
    // Seen by the closer look only: give it a frame of its own.
    if (huntSpot && tracks.includes(huntSpot) && iou(huntSpot.box, spot) > 0.1) huntSpot.box = spot;
    else { huntSpot = Object.assign(newTrack('spot', { name: hunt.name, box: spot, score: 1 }, 9), {}); tracks.push(huntSpot); }
    huntSpot.lookedAt = now; hunt.box = [...spot]; hunt.seenAt = now;
  }
  if (huntSpot && now - huntSpot.lookedAt > 5000) tracks = tracks.filter(x => x !== huntSpot);
  if (hunt.box && !hunt.found && hunt.seenAt === now) { hunt.found = true; navigator.vibrate?.([40, 60, 40]); if (talk) say(`Found ${hunt.name}`); }
  if (hunt.found && now - hunt.seenAt > 12000) { hunt.found = false; hunt.box = null; }
}
const wantedNow = () => hunt && (tracks.find(t => t === huntSpot) || tracks.filter(t => isWanted(t) && t.hits > 1).sort((a, b) => a.missed - b.missed || b.score - a.score)[0]);

/* ---------- where the person's own things were last seen ---------- */

const keepSightings = () => store.get('smartcam.remember', true);
function ago(ms) {
  const m = Math.round(ms / 60000), h = Math.round(m / 60), d = Math.round(h / 24);
  return m < 2 ? 'just now' : m < 60 ? `${m} minutes ago` : h < 24 ? `${h} hour${h > 1 ? 's' : ''} ago` : `${d} day${d > 1 ? 's' : ''} ago`;
}
const lastSeen = id => { const s = sightings[id]; return s ? (s.place ? s.place + ', ' : '') + ago(Date.now() - s.at) : ''; };
function noteSightings() {
  if (!things.length || !keepSightings()) return;
  let any = false;
  for (const t of tracks) {
    const old = sightings[t.mine];
    if (!t.mine || t.missed || t.hits < 5 || (old && Date.now() - old.at < 20000)) continue;
    // A small picture of the surroundings, with the thing ringed.
    const src = frame(360), c = document.createElement('canvas'), p = c.getContext('2d'), [x, y, w, h] = t.box;
    c.width = src.width; c.height = src.height; p.drawImage(src, 0, 0);
    outline(p, [x * c.width - 3, y * c.height - 3, w * c.width + 6, h * c.height + 6], ICE, { s: 1.2 });
    sightings[t.mine] = { at: Date.now(), place, pic: c.toDataURL('image/jpeg', 0.6) }; any = true;
  }
  if (any) store.set('smartcam.seen', sightings);
}
async function faceLoop(s) {
  let lastNamed = 0, count = 0;
  await facesUp;
  while (running(s)) {
    if (video.readyState < 2 || document.hidden) { await nap(150); continue; }
    const t = performance.now();
    try {
      const mine = tracks.filter(x => x.kind === 'face');
      const named = mine.length !== count || mine.some(x => x.faces.length < 3) || t - lastNamed > 900;
      if (named) lastNamed = t;
      follow();
      const from = [...drift], found = await findFaces(frame(960), named);
      if (!running(s)) return;
      follow();
      for (const f of found) { f.box[0] += drift[0] - from[0]; f.box[1] += drift[1] - from[1]; }
      count = found.length;
      update('face', found); list();
    } catch (e) { console.warn('Face pass failed', e); await nap(500); }
    await nap(Math.max(60, (performance.now() - t) * 0.6));
  }
}

/* ---------- drawing ---------- */

// Clear of the buttons: the strip at the top and the panel at the bottom.
let above = 68, below = 180;
function measure() { above = $('top').offsetHeight; below = $('bottom').offsetHeight; $('stage').style.setProperty('--dock', below + 'px'); }
const watchBottom = new ResizeObserver(measure); watchBottom.observe($('bottom')); watchBottom.observe($('top'));
function geometry() {
  const vw = $('stage').clientWidth, vh = $('stage').clientHeight, held = mode === 'still';
  const src = held ? [still.width, still.height] : [video.videoWidth, video.videoHeight];
  const top = held ? still.offsetTop : 0, tall = held ? still.offsetHeight : vh;
  const k = (held ? Math.min : Math.max)(vw / (src[0] || 1), tall / (src[1] || 1));
  const w = src[0] * k, h = src[1] * k;
  return { vw, vh, w, h, x: (vw - w) / 2, y: top + (tall - h) / 2, flip: mirror && mode === 'live', above, below };
}
const onView = (b, g) => [g.x + (g.flip ? 1 - b[0] - b[2] : b[0]) * g.w, g.y + b[1] * g.h, b[2] * g.w, b[3] * g.h];

// A phone shows only the middle of a wide camera picture; skip things that are mostly cut off.
function onScreen(b, g) {
  const [x, y, w, h] = onView(b, g);
  const w2 = Math.min(x + w, g.vw) - Math.max(x, 0), h2 = Math.min(y + h, g.vh) - Math.max(y, 0);
  return w2 > 0 && h2 > 0 && w2 * h2 > 0.35 * w * h;
}
// What deserves a label: steady tracks, minus the body box of anyone whose face is already framed.
function shown() {
  const g = geometry();
  const faces = tracks.filter(t => t.kind === 'face' && t.hits > 1);
  return [...faces, ...tracks.filter(isSpot), ...tracks.filter(t => t.kind === 'thing' && t.hits > 1 && onScreen(t.box, g) && !(isPerson(t) && !t.called && faces.some(f => inside(f.box, t.box)))).sort((a, b) => b.hits > 8 && a.hits > 8 ? a.id - b.id : b.score - a.score)];
}
const isSpot = t => t.kind === 'spot';
const isPerson = t => t.name === PERSON || /^person$/i.test(t.called || '');
const person = t => t.who && people.find(p => p.id === t.who);
const small = s => /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
const plain = t => typeof t.name === 'number' ? THING_NAMES[t.better ?? t.name] : t.name;
const nameOf = t => {
  if (t.kind === 'face') return person(t)?.name || 'New face';
  const given = things.find(x => x.id === t.mine)?.name || t.called;
  if (given) return given;
  const name = t.exact || plain(t), brand = t.brand?.name;
  if (brand && name === 'Something') return brand;
  return brand && !name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${small(name)}` : name;
};
// The quiet second line under a name.
function moreAbout(t) {
  if (t.kind === 'face') return person(t) ? '' : 'Tap to add a name';
  const bare = w => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), says = (t.words || []).filter(w => !t.brand || bare(w) !== bare(t.brand.name));
  // Not sure enough of the exact type to say so, but close: offer the best guess as one.
  const perhaps = !t.exact && !t.called && !t.mine && t.looks > 1 && mode === 'live' && t.maybe[0];
  if (perhaps && !says.length) return `Maybe ${/^[A-Z][a-z]/.test(perhaps) && !BRANDS.some(b => perhaps.startsWith(b)) ? small(perhaps) : perhaps}`;
  return says.length ? `It says “${says.join(' ').slice(0, 60)}”` : t.exact && !t.called && !t.mine && !t.byTap && t !== guess && !t.exact.toLowerCase().includes(plain(t).toLowerCase()) ? plain(t) : '';
}

const FACE = '#ff7a59', ICE = '#a8f0ff';
// A fine outline. The one being aimed at also gets a light that runs round it.
function outline(c, [x, y, w, h], colour, { s = 1, dashed = false, light = null } = {}) {
  const r = Math.min(26 * s, w * 0.24, h * 0.24), round = 2 * (w + h) - 8 * r + 2 * Math.PI * r;
  c.lineCap = 'round'; c.strokeStyle = colour; c.shadowColor = '#03181ccc'; c.shadowBlur = 6 * s;
  c.lineWidth = 2 * s; c.setLineDash(dashed ? [6 * s, 7 * s] : []);
  const was = c.globalAlpha; if (light !== null) c.globalAlpha = was * 0.55;
  c.beginPath(); c.roundRect(x, y, w, h, r); c.stroke(); c.globalAlpha = was;
  if (light !== null) { c.lineWidth = 4 * s; c.setLineDash([round * 0.16, round * 0.84]); c.lineDashOffset = -light * round; c.stroke(); c.lineDashOffset = 0; }
  c.setLineDash([]); c.shadowBlur = 0;
}
const LABEL_H = 28, DOT_IN = 13;      // DOT_IN: how far the dot sits inside the end of its label
function dot(c, x, y, s = 1) {
  c.fillStyle = '#03181c80'; c.beginPath(); c.arc(x, y, 5 * s, 0, 7); c.fill();
  c.fillStyle = '#fff'; c.beginPath(); c.arc(x, y, 2.5 * s, 0, 7); c.fill();
}
const middle = ([x, y, w, h], g) => [Math.min(Math.max(x + w / 2, 10), g.vw - 10), Math.min(Math.max(y + h / 2, (g.above || 0) + 10), g.vh - (g.below || 0) - 10)];
// A marker is one piece: a dot on the thing with its name running right or left of it. If there is no room, only the dot stays.
// Framed things have their name on top. Gives [x, y, flipped].
function labelSpot(box, lw, g, taken, framed, t = {}) {
  const [x, y, w, h] = box, [cx, cy] = middle(box, g), lo = (g.above || 0) + 4, hi = g.vh - (g.below || 0) - LABEL_H - 4;
  const tries = framed ? [[x, y - LABEL_H - 8], [x, y + h + 8], [x + 10, y + 10], [x + 10, y + h - LABEL_H - 10]]
    : [0, -0.24, 0.24].flatMap(k => [[cx - DOT_IN, cy + k * h - LABEL_H / 2, false], [cx + DOT_IN - lw, cy + k * h - LABEL_H / 2, true]]);
  const fits = ([X, Y]) => X >= 4 && X + lw <= g.vw - 4 && Y >= lo && Y <= hi && !taken.some(r => X < r[0] + r[2] + 6 && X + lw + 6 > r[0] && Y < r[1] + r[3] + 6 && Y + LABEL_H + 6 > r[1]);
  // Stay on the side it was on, so names do not jump about.
  const side = tries[t.side] && fits(tries[t.side]) ? t.side : tries.findIndex(fits);
  t.side = side;
  const at = tries[side] || (framed ? [Math.max(4, Math.min(x, g.vw - lw - 4)), Math.max(lo, Math.min(y - LABEL_H - 8, hi))] : null);
  if (at) taken.push([at[0], at[1], lw, LABEL_H]);
  return at;
}

const tags = new Map();
function tagFor(t) {
  let el = tags.get(t.id);
  if (!el) {
    el = document.createElement('button');
    el.type = 'button';
    if (t.kind === 'face') { el.className = 'face'; el.onclick = () => openName(t); } else el.onclick = () => isSpot(t) ? shoot() : inspect(t);
    $('labels').append(el); tags.set(t.id, el);
  }
  const name = t.kind === 'face' && !person(t) ? 'Tap to name' : nameOf(t);
  el.classList.toggle('mine', !!t.mine);
  if (el.textContent !== name) { el.textContent = name; el.w = el.offsetWidth; el.classList.add('in'); }
  return el;
}
// The thing being aimed at: nearest the middle, small things in front of big ones. It only changes when another is clearly nearer.
let aimedAt = 0, wanted = null, wantedAt = 0, ring = null;
function takeAim(items, g) {
  const cx = g.vw / 2, cy = (g.above + g.vh - g.below) / 2, reach = Math.min(g.vw, g.vh - g.above - g.below) / 2;
  const cost = t => {
    const [x, y, w, h] = onView(t.at, g), off = Math.hypot(x + w / 2 - cx, y + h / 2 - cy) / reach, over = cx > x && cx < x + w && cy > y && cy < y + h;
    return off * (over ? 0.5 : 1) + (over ? 0 : 0.35) + 0.5 * Math.sqrt(Math.min(1, w * h / (g.vw * g.vh)));
  };
  let best = null, low = 1.25;
  for (const t of items) { const c = cost(t); if (c < low) { low = c; best = t; } }
  const asked = wantedNow();
  if (hunt) best = asked || null;
  const now = performance.now(), held = aim && items.includes(aim) && !hunt;
  if (best === aim) { wanted = null; return; }
  if (held && best && cost(aim) - low < 0.08) { wanted = null; return; }
  if (held && wanted !== best) { wanted = best; wantedAt = now; return; }
  if (held && now - wantedAt < 220) return;
  aim = best; aimedAt = now; wanted = null; listKey = ''; list();
}
const framed = t => t.kind === 'face' || t === chosen;
// Still being worked out: its exact name or brand may yet change.
const unsettled = t => t.kind === 'thing' && t !== guess && (!smartOn || t.pending || (mode === 'live' && t.name !== PERSON && t.looks < 3));
let lightOn = 0;
function draw(now) {
  requestAnimationFrame(draw);
  if (mode === 'start') { for (const el of tags.values()) el.remove(); tags.clear(); return; }
  if (mode === 'live') follow();
  const g = geometry(), r = Math.min(2, devicePixelRatio || 1);
  if (overlay.width !== Math.round(g.vw * r) || overlay.height !== Math.round(g.vh * r)) { overlay.width = Math.round(g.vw * r); overlay.height = Math.round(g.vh * r); }
  pen.setTransform(r, 0, 0, r, 0, 0); pen.clearRect(0, 0, g.vw, g.vh);
  const items = shown(), alive = new Set();
  for (const t of items) for (let i = 0; i < 4; i++) t.at[i] += (t.box[i] - t.at[i]) * (mode === 'still' ? 1 : 0.22);
  if (mode === 'live') takeAim(items, g);
  const lit = mode === 'live' ? aim || guess : chosen, seen = items.filter(t => t !== lit || mode === 'still'), taken = [];
  if (lit && (lit === guess || items.includes(lit))) {
    // One frame that glides from thing to thing.
    const to = onView(lit.at, g), pad = 6;
    to[0] -= pad; to[1] -= pad; to[2] += pad * 2; to[3] += pad * 2;
    ring = ring ? ring.map((v, i) => v + (to[i] - v) * (calm ? 1 : 0.22)) : to;
    // The light runs while it is still working things out, then the frame settles.
    outline(pen, ring, lit.kind === 'face' ? FACE : ICE, { light: !calm && unsettled(lit) ? (now / 1800) % 1 : null, dashed: lit.kind === 'face' && !lit.who });
  } else ring = null;
  if (mode === 'live' && slipped()) pointTo(onView(hunt.box, g), g);
  for (const t of seen.sort((a, b) => framed(b) - framed(a))) {
    const p = onView(t.at, g), el = tagFor(t), dim = chosen ? t !== chosen : !!spot && spot !== nameOf(t);
    alive.add(t.id); el.classList.toggle('dim', dim);
    pen.globalAlpha = dim ? 0.25 : 1;
    const at = labelSpot(p, el.w, g, taken, framed(t), t);
    if (t.kind === 'face') { if (t !== lit) outline(pen, p, FACE, { dashed: !t.who }); } else if (t !== lit && !at) dot(pen, ...middle(p, g));
    pen.globalAlpha = 1;
    el.style.visibility = at ? '' : 'hidden';
    el.classList.toggle('left', !!at?.[2]); el.classList.toggle('bare', framed(t));
    if (at) el.style.transform = `translate(${at[0].toFixed(1)}px,${at[1].toFixed(1)}px)`;
  }
  for (const [id, el] of tags) if (!alive.has(id)) { el.remove(); tags.delete(id); }
}
// The thing asked for has slipped out of view: an arrow at the edge shows which way to turn back.
function slipped() {
  if (!hunt?.box) return false;
  const g = geometry(), [x, y, w, h] = onView(hunt.box, g), w2 = Math.min(x + w, g.vw) - Math.max(x, 0), h2 = Math.min(y + h, g.vh - g.below / 2) - Math.max(y, 0);
  return !(w2 > 0 && h2 > 0 && w2 * h2 > 0.3 * w * h);
}
function pointTo([x, y, w, h], g) {
  const cx = g.vw / 2, cy = (g.above + g.vh - g.below) / 2, dx = x + w / 2 - cx, dy = y + h / 2 - cy, mx = g.vw / 2 - 34, my = (g.vh - g.below - g.above) / 2 - 34;
  const k = Math.min(mx / Math.abs(dx || 1), my / Math.abs(dy || 1));
  pen.save(); pen.translate(cx + dx * k, cy + dy * k); pen.rotate(Math.atan2(dy, dx));
  pen.fillStyle = ICE; pen.beginPath(); pen.arc(0, 0, 22, 0, 7); pen.fill();
  pen.strokeStyle = '#062a30'; pen.lineWidth = 3; pen.lineCap = pen.lineJoin = 'round'; pen.beginPath(); pen.moveTo(-8, 0); pen.lineTo(9, 0); pen.moveTo(2, -7); pen.lineTo(9, 0); pen.lineTo(2, 7); pen.stroke(); pen.restore();
}
const calm = matchMedia('(prefers-reduced-motion:reduce)').matches;

let listKey = '';
const huntHint = () => !smartOn && !hunt.classes.size ? 'Still loading, one moment' : hunt.thing && sightings[hunt.thing] ? `Last seen: ${lastSeen(hunt.thing)}` : 'Move the phone slowly around the room';
// The big line at the bottom: the name of whatever the camera is pointed at.
function hero() {
  const waitingNow = $('stage').classList.contains('waiting'), t = aim || guess;
  const [name, about] = waitingNow ? [`${Math.min(99, Math.floor(gotBytes / totalBytes * 100))}%`, 'Getting ready, first time only']
    : hunt && (slipped() || !t) ? hunt.found && hunt.box ? [hunt.name, slipped() ? 'Turn back towards the arrow' : 'It was just here'] : [`Looking for ${hunt.thing || hunt.who || hunt.brand ? hunt.name : small(hunt.name)}`, huntHint()]
    : t ? [t.kind === 'face' && !person(t) ? 'Someone new' : isSpot(t) ? hunt?.name || '' : nameOf(t), hunt ? 'Found it' : moreAbout(t)] : [ready ? 'Point at something' : '', ''];
  const box = $('hero');
  box.classList.toggle('face', t?.kind === 'face'); box.disabled = !t || waitingNow;
  if ($('heroName').textContent !== name) { $('heroName').textContent = name; if (!waitingNow && !calm) $('heroName').animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'ease-out' }); }
  $('heroAbout').textContent = about;
}
function list() {
  if (mode === 'live') hero();
  const groups = new Map();
  for (const t of shown()) {
    const name = nameOf(t), e = groups.get(name) || { n: 0, face: t.kind === 'face', t };
    e.n++; groups.set(name, e);
  }
  if (mode === 'live') { sayNew(groups); offerName(); }
  const key = JSON.stringify([[...groups].map(([n, e]) => [n, e.n]), sceneText, mode, spot, !!ready]);
  if (key === listKey) return;
  listKey = key;
  $('scene').textContent = sceneText;
  $('list').replaceChildren(...[...groups].sort((a, b) => b[1].face - a[1].face || a[0].localeCompare(b[0])).map(([name, e]) => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = name + (e.n > 1 ? ' ×' + e.n : '');
    b.className = (e.face ? 'face' : '') + (spot === name ? ' hold' : '');
    b.onclick = () => name === 'New face' ? openName(e.t) : mode === 'still' && !e.face ? inspect(e.t) : pickOut(name);
    li.append(b); return li;
  }));
  if (!groups.size) {
    const li = document.createElement('li'), p = document.createElement('p');
    p.textContent = mode === 'live' ? 'Point at something' : looking || !ready || $('stage').classList.contains('waiting') ? 'Looking…' : 'Nothing recognised here';
    li.append(p); $('list').append(li);
  }
}
// Tapping a name keeps that thing lit and dims the rest, for a few seconds.
let spotTimer;
function pickOut(name) {
  spot = spot === name ? null : name; clearTimeout(spotTimer);
  if (spot) { spotTimer = setTimeout(() => { spot = null; list(); }, 5000); if (talk) say(name); }
  list();
}

/* ---------- saying names, offering to add a face ---------- */

const said = new Map();
function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}
function sayNew(groups) {
  if (!talk || speechSynthesis.speaking) return;
  const now = Date.now(), fresh = [];
  for (const [name, e] of groups) {
    if (name === 'New face' || e.t.hits < 4) continue;
    if (now - (said.get(name) || 0) > 20000) fresh.push(name);
    said.set(name, now);
  }
  if (fresh.length) say(fresh.slice(0, 4).join(', '));
}
// Only until the first person is saved, and only once: after that people know to tap a face.
let offered = store.get('smartcam.offered', false);
function offerName() {
  if (offered || people.length || naming || document.querySelector('dialog[open]')) return;
  const t = tracks.find(t => t.kind === 'face' && t.hits > 2 && t.faces.length > 1);
  if (!t) return;
  offered = true; store.set('smartcam.offered', true);
  $('askThumb').src = thumbOf(t); $('ask').hidden = false;
  $('askYes').onclick = () => { $('ask').hidden = true; openName(t); };
  $('askNo').onclick = () => { $('ask').hidden = true; };
}

/* ---------- camera, photo, freeze ---------- */

function clearView() { tracks = []; held = null; huntSpot = null; if (mode !== 'live' || !hunt) place = ''; fit = null; placeAt = 0; showPlace(); sceneText = ''; listKey = ''; list(); }
let awake = null;       // keeps the screen on while the camera is
async function stayAwake() { if (mode === 'live' && !document.hidden) try { awake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', stayAwake);
function stopCamera() { awake?.release().catch(() => {}); awake = null; stream?.getTracks().forEach(t => t.stop()); stream = null; video.srcObject = null; }

async function startCamera(auto) {
  const note = $('startNote');
  if (!navigator.mediaDevices?.getUserMedia) { note.textContent = 'There is no camera access here. Use a photo, or open this page in your browser.'; return; }
  try { sessionStorage.setItem('smartcam.start', Date.now()); } catch {}
  $('btnCamera').disabled = true;
  try {
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: facing }, ...size } });
    stopCamera(); stream = next;
    video.srcObject = stream; await video.play();
  } catch (e) {
    if (!auto) note.textContent = e.name === 'NotFoundError' ? 'No camera found. You can use a photo instead.'
      : e.name === 'NotReadableError' ? 'Another app is using the camera. Close it, then press Start.'
      : 'The camera is blocked. Allow it in your browser and press Start, or use a photo. The Claude phone app has no camera access, so open this page in your browser there.';
    if (mode !== 'start') { toast('That camera could not be opened.'); }
    return;
  } finally { $('btnCamera').disabled = false; try { sessionStorage.removeItem('smartcam.start'); } catch {} }
  const got = stream.getVideoTracks()[0], side = got.getSettings().facingMode;
  mirror = side ? side === 'user' : !/back|rear|environment/i.test(got.label);
  video.classList.toggle('mirror', mirror);
  got.onended = () => { if (stream) { toast('The camera was disconnected.'); close(); } };
  store.set('smartcam.used', true);
  goLive();
}
async function goLive() {
  const s = ++session;
  const loaded = load();
  setMode('live'); putAway(); clearView();
  try { await loaded; } catch { return; }
  if (!running(s)) return;
  listKey = ''; list();
  thingLoop(s); faceLoop(s);
  stayAwake();
}
function close() { session++; if (hunt) endHunt(); stopCamera(); putAway(); clearView(); said.clear(); setMode('start'); }

function toStill(source, sw, sh, [ax, ay, aw, ah] = WHOLE) {
  const w = sw * aw, h = sh * ah, k = Math.min(1, 1920 / Math.max(w, h));
  still.width = Math.round(w * k); still.height = Math.round(h * k);
  const c = still.getContext('2d');
  c.drawImage(source, ax * sw, ay * sh, w, h, 0, 0, still.width, still.height);
}
// A still gets one careful pass; the live names stay up until it finishes.
let looking = false;
async function lookAtStill() {
  const s = ++session;
  looking = true; listKey = ''; list();
  try {
    await load();
    // The full picture first, so names appear at once, then four close-ups for small things. Exact names, brands and faces follow.
    let all = [], known = tracks.filter(t => t.kind === 'thing' && t.print);
    for (const parts of [[WHOLE], closeUps(WHOLE)]) {
      const { found } = await findThings(still, parts, [], true);
      if (s !== session) return;
      all = [...all, ...found.flatMap(({ part, found }) => found.map(f => ({ ...f, zoom: part[2] < 1 })))];
      tracks = tracks.filter(t => t.kind === 'face' || t === chosen);
      update('thing', tidy(all), true); still.found = all;
      // Keep what the live view had already worked out about the same things.
      for (const t of tracks) {
        const k = !t.print && t.kind === 'thing' && known.find(k => k !== t && iou(k.box, t.box) > (k.name === t.name ? 0.6 : 0.8));
        if (k) for (const f of ['name', 'near', 'print', 'looks', 'better', 'exact', 'maybe', 'brand', 'words', 'mine', 'alike']) t[f] = k[f];
      }
      looking = !tracks.length && parts[0] === WHOLE; listKey = ''; list();
    }
    looking = false; listKey = ''; list();
    const faces = facesUp.then(() => findFaces(still, true)).then(found => { if (s === session) { tracks = tracks.filter(t => t.kind !== 'face'); update('face', found, true); list(); } });
    const studied = smart.then(() => studyStill(s));
    if (facesOn && smartOn) await Promise.all([faces, studied]);
    else Promise.all([faces, studied]).catch(console.warn);        // still arriving: the names fill in when they do
  } catch (e) { console.warn(e); if (ready) toast('This picture could not be read. Try another one.'); }
  finally { if (s === session) { looking = false; listKey = ''; list(); } }
}
// Looks closely at everything in the picture, a few at a time, and reads the biggest things that could carry a brand.
async function studyStill(s) {
  const size = t => Math.sqrt(t.box[2] * t.box[3]) * t.score;
  const all = tracks.filter(t => t.kind === 'thing' && !t.studied && t.name !== PERSON && typeof t.name === 'number').sort((a, b) => size(b) - size(a)).slice(0, 30);
  const read = new Set(all.filter(t => canRead(t) && Math.min(t.box[2] * still.width, t.box[3] * still.height) > 60).slice(0, 8));
  for (let i = 0; i < all.length; i += 4) {
    const seen = await lookAt(still, all.slice(i, i + 4).map(t => asLook(t, read.has(t))));
    if (s !== session) return;
    for (const t of all.slice(i, i + 4)) t.readAt = read.has(t) ? 1 : 0;
    learn(seen, true); list(); if (chosen) drawCard(chosen);
  }
  // Nothing found at all: say what the whole picture shows.
  if (!tracks.length) {
    const box = [0.05, 0.05, 0.9, 0.9], [v] = await lookAt(still, [{ id: 0, any: true, read: true, box }]);
    if (s !== session) return;
    if (v && (v.clear || v.brand)) tracks.push(Object.assign(newTrack('thing', { name: v.clear ? v.exact : 'Something', box, score: 1 }, 9), { print: v.print, exact: v.clear ? v.exact : null, maybe: v.maybe, brand: v.brand, words: v.words, readAt: 1, looks: 1, studied: true, byTap: true }));
  }
  takePlace(await whereAmI(still), 1);
  if (s !== session) return;
  // Then brands anywhere: on the thing they are printed on, or by themselves.
  const bitmap = await createImageBitmap(still), marks = await ask('scan', { bitmap }, [bitmap]);
  if (s !== session) return;
  for (const { name, how, box } of marks) {
    const on = tracks.filter(t => t.kind === 'thing' && inside(box, t.box)).sort((a, b) => a.box[2] * a.box[3] - b.box[2] * b.box[3]), host = on.find(t => !isPerson(t) && typeof t.name === 'number' && canRead(t));
    if (host && (!host.brand || host.brand.name === name)) host.brand ??= { name, how };
    else if (!on.some(t => t.brand?.name === name) && !tracks.some(t => t.name === name)) tracks.push(Object.assign(newTrack('thing', { name, box, score: 1 }, 9), { brand: { name, how }, readAt: 1, looks: 1 }));
  }
  list(); if (chosen) drawCard(chosen);
}
async function shoot() {
  if (mode !== 'live' || !video.videoWidth) return;
  // Keep what was on screen, not the parts beyond its edges. Never mirrored, so print stays readable.
  const [ax, ay, aw, ah] = visible();
  toStill(video, video.videoWidth, video.videoHeight, [ax, ay, aw, ah]);
  if (hunt) endHunt();
  tracks = tracks.filter(t => !isSpot(t));
  for (const t of tracks) for (const b of [t.box, t.at]) { b[0] = (b[0] - ax) / aw; b[1] = (b[1] - ay) / ah; b[2] /= aw; b[3] /= ah; }
  setMode('still');
  return lookAtStill();
}
function back() { sceneText = ''; if (stream) goLive(); else close(); }
async function openPhoto(file) {
  if (!file) return;
  let img;
  try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { const m = 'That file is not a picture I can open. Try a JPEG or PNG.'; $('startNote').textContent = m; toast(m); return; }
  clearView();
  putAway();
  toStill(img, img.width, img.height); img.close();
  setMode('still');
  return lookAtStill();
}

/* ---------- people ---------- */

function thumbOf(t) {
  const src = mode === 'still' ? still : frame(960), [x, y, w, h] = t.box;
  const side = Math.min(Math.max(w * src.width, h * src.height) * 1.3, src.width, src.height), c = document.createElement('canvas');
  const left = Math.min(Math.max((x + w / 2) * src.width - side / 2, 0), src.width - side), top = Math.min(Math.max((y + h / 2) * src.height - side / 2, 0), src.height - side);
  c.width = c.height = 112;
  c.getContext('2d').drawImage(src, left, top, side, side, 0, 0, 112, 112);
  return c.toDataURL('image/jpeg', 0.8);
}
function openName(t) {
  if (!t.faces.length) return toast('Hold still for a moment, then tap again.');
  $('ask').hidden = true;
  naming = { track: t, thumb: thumbOf(t), faces: [...t.faces] };
  openNameBox(person(t)?.name || '', 'Who is this?', people);
}
$('nameBox').onclose = () => { naming = null; };

/* ---------- one thing up close: tap anything ---------- */

let chosen = null;
function putAway() { chosen = null; $('card').hidden = true; }
$('cardClose').onclick = () => { putAway(); list(); };

// Where a tap landed, from 0 to 1 across the picture.
function pointOf(e) {
  const g = geometry(), r = $('stage').getBoundingClientRect(), x = (e.clientX - r.left - g.x) / g.w, y = (e.clientY - r.top - g.y) / g.h;
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}
async function tapped(e) {
  if (!ready || looking || document.body.classList.contains('asking')) return;
  const p = pointOf(e);
  if (!p) return;
  if (mode === 'live') { await shoot(); if (mode !== 'still') return; }
  const g = geometry(), mx = 14 / g.w, my = 14 / g.h;       // a fingertip's margin, for small things
  const hit = shown().filter(t => p.x > t.box[0] - mx && p.x < t.box[0] + t.box[2] + mx && p.y > t.box[1] - my && p.y < t.box[1] + t.box[3] + my).sort((a, b) => a.box[2] * a.box[3] - b.box[2] * b.box[3])[0];
  if (hit?.kind === 'face') return openName(hit);
  if (hit && !isPerson(hit)) return inspect(hit);
  // Nothing labelled there: try three sizes around the point and keep the clearest answer.
  const s = session, W = still.width, H = still.height, looks = [0.2, 0.36, 0.6].map((k, id) => {
    const side = Math.min(W, H) * k, w = side / W, h = side / H;
    return { id, any: true, read: id === 1, box: [Math.min(Math.max(p.x - w / 2, 0), 1 - w), Math.min(Math.max(p.y - h / 2, 0), 1 - h), w, h] };
  });
  showCard('Looking…');
  try {
    await ready;
    if (!smartOn) return putAway(), toast('Exact names are still loading. Try again in a moment.');
    const seen = await lookAt(still, looks);
    if (s !== session) return;
    // The tightest look that gives a clear answer wins: a wide one tends to name the wall behind.
    const best = seen.find(v => v.clear) || [...seen].sort((a, b) => b.sure - a.sure)[0], sure = best.clear;
    const t = newTrack('thing', { name: 'Something new', box: looks[best.id].box, score: 1 }, 9);
    Object.assign(t, { print: best.print, maybe: sure ? best.maybe : [best.exact, ...best.maybe], exact: sure ? best.exact : null, brand: seen.map(v => v.brand).find(Boolean) || null, words: seen[1].words, readAt: 1, looks: 1, unsure: !sure, byTap: true });
    tracks = tracks.filter(x => !(x.byTap && x.unsure)); tracks.push(t);
    inspect(t);
  } catch (e) { console.warn(e); putAway(); toast('That did not work. Tap again.'); }
}
for (const el of [video, still]) el.addEventListener('click', tapped);

function showCard(title, about = '', pic = '') { $('cardPic').hidden = !pic; if (pic) $('cardPic').src = pic; $('cardName').textContent = title; $('cardAbout').textContent = about; $('cardMaybe').replaceChildren(); $('card').hidden = false; }
async function inspect(t) {
  if (mode === 'live') {
    const { box } = t; await shoot();       // shoot() moves the box along with the picture
    t = tracks.filter(x => x.kind === 'thing').map(x => [x, iou(x.box, box)]).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (mode !== 'still' || !t) return;
  }
  chosen = t; drawCard(t); list();
  if (t.called || t.byTap || t.readAt || (t.studied && !canRead(t)) || typeof t.name !== 'number') return;
  const s = session;
  t.readAt = 1; t.pending = true; drawCard(t); await smart;
  const seen = await lookAt(still, [asLook(t, canRead(t))]).catch(() => []);
  t.pending = false;
  if (s !== session) return;
  learn(seen, true); if (chosen === t) { drawCard(t); list(); }
}
function drawCard(t) {
  const name = nameOf(t), bits = [];
  if (t.about) bits.push(t.about);
  else if (t.unsure) bits.push('Tell it once and it will know next time.');
  else {
    if (t.brand) bits.push(t.brand.how === 'print' ? `Brand: ${t.brand.name}, read from the print.` : t.brand.how === 'shape' ? `Make: ${t.brand.name}, going by its shape.` : `Brand: ${t.brand.name}, going by the logo.`);
    const more = moreAbout(t);
    if (more) bits.push(more.endsWith('”') ? more + '.' : `A kind of ${small(more)}.`);
    if (!smartOn) bits.push('Its exact name and brand are still loading.');
    else if (t.pending) bits.push('Looking closer…');
  }
  if (t.mine && sightings[t.mine]) bits.push('One of yours.');
  showCard(t.unsure ? 'Not sure what this is' : name, bits.join(' '), t.thumb ??= thumbOf(t));
  if (t.about || t.mine) return;
  const others = t.maybe.filter(n => n && !name.toLowerCase().includes(n.toLowerCase())).slice(0, 3);
  $('cardMaybe').replaceChildren(...others.map(n => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = n + '?';
    b.onclick = () => { t.exact = n; t.unsure = false; t.mine = null; drawCard(t); list(); };
    return b;
  }));
}
$('cardTeach').onclick = async e => {
  const t = chosen, b = e.currentTarget;
  if (!t) return;
  if (!smartOn) return toast('Still loading. Try again in a moment.');
  b.disabled = true;
  try {
    // Three framings, so it is recognised from a little nearer or farther too.
    const [x, y, w, h] = t.box, grow = k => { const W = Math.min(1, w * k), H = Math.min(1, h * k); return [Math.min(Math.max(x + (w - W) / 2, 0), 1 - W), Math.min(Math.max(y + (h - H) / 2, 0), 1 - H), W, H]; };
    const seen = await lookAt(still, [1, 0.8, 1.3].map((k, id) => ({ id, any: true, box: grow(k) })));
    naming = { track: t, thumb: thumbOf(t), prints: seen.map(v => pack(v.print)) };
    openNameBox(things.find(q => q.id === t.mine)?.name || (t.unsure ? '' : nameOf(t)), 'What is this?', things);
  } catch (err) { console.warn(err); toast('It could not learn this one. Check your connection and try again.'); }
  finally { b.disabled = false; }
};

/* ---------- saving names ---------- */

function openNameBox(value, heading, known) {
  $('nameThumb').src = naming.thumb; $('nameTitle').textContent = heading;
  $('nameNote').textContent = naming.prints ? keepSightings() ? 'Saved only on this device, with one picture of where it was last seen.' : 'Saved only on this device.' : 'Saved only on this device. Check with them first.';
  $('nameInput').value = value;
  $('known').replaceChildren(...known.map(p => new Option(p.name)));
  $('nameBox').showModal(); $('nameInput').focus(); $('nameInput').select();
}
function saveThing(name) {
  const { track, thumb, prints } = naming, old = things.find(t => t.id === track.mine) || things.find(t => t.name.toLowerCase() === name.toLowerCase());
  if (old) { old.name = name; old.thumb = thumb; old.prints = [...old.prints, ...prints].slice(-12); track.mine = old.id; }
  else { const t = { id: 't' + Date.now().toString(36), name, thumb, prints }; things.push(t); track.mine = t.id; }
  track.votes = [track.mine]; track.alike = 1; track.unsure = false;
  for (const t of tracks) if (t !== track && t.mine === track.mine) { t.mine = null; t.votes = []; }
  const ok = store.set('smartcam.things', things);
  $('nameBox').close(); drawCard(track); list();
  toast(ok ? `Got it. I'll know ${name} when I see it.` : `I'll know ${name} until you close this page. This browser is not saving data.`);
}
$('nameForm').onsubmit = e => {
  e.preventDefault();
  const name = $('nameInput').value.trim();
  if (!name) return $('nameInput').focus();
  if (naming.prints) return saveThing(name);
  const { track, thumb, faces } = naming, current = person(track);
  const same = people.find(p => p.name.toLowerCase() === name.toLowerCase());
  // Keep up to five more looks gathered while the box was open.
  const looks = [...new Set([...faces, ...track.faces])].slice(-5).map(f => Array.from(f, v => +v.toFixed(4)));
  if (current && !same) current.name = name;
  else if (same) { same.faces = [...same.faces, ...looks].slice(-15); same.thumb = thumb; }
  else people.push({ id: 'p' + Date.now().toString(36), name, thumb, faces: looks });
  const ok = store.set('smartcam.people', people);
  $('nameBox').close(); recheck();
  toast(ok ? `Got it. I'll recognise ${name} from now on.` : `I'll recognise ${name} until you close this page. This browser is not saving data.`);
};
function row(p, forget) {
  const li = document.createElement('li'), img = new Image(), s = document.createElement('span'), b = document.createElement('button'), seen = sightings[p.id];
  img.src = p.thumb; img.alt = ''; s.textContent = p.name; b.type = 'button'; b.textContent = 'Forget'; b.ariaLabel = `Forget ${p.name}`;
  b.onclick = () => { forget(p); recheck(); showPeople(); };
  li.append(img, s, b);
  if (seen) {
    const when = document.createElement('small'), look = document.createElement('details'), top = document.createElement('summary'), pic = new Image();
    when.textContent = `Last seen: ${lastSeen(p.id)}`; s.append(when);
    top.textContent = 'Show where'; pic.src = seen.pic; pic.alt = `Where ${p.name} was last seen`; look.append(top, pic); li.append(look);
  }
  return li;
}
function forgetThing(p) { delete sightings[p.id]; store.set('smartcam.seen', sightings); things = things.filter(q => q !== p); store.set('smartcam.things', things); for (const t of tracks) if (t.mine === p.id) { t.mine = null; t.votes = []; } if (chosen) drawCard(chosen); }
function showPeople() {
  $('people').replaceChildren(...people.map(p => row(p, () => { people = people.filter(q => q !== p); store.set('smartcam.people', people); })), ...things.map(p => row(p, forgetThing)));
  const none = !people.length && !things.length;
  if (none) { const li = document.createElement('li'); li.textContent = 'Nothing saved yet.'; $('people').append(li); }
  $('btnForget').hidden = none; $('btnForget').textContent = 'Forget all'; $('btnForget').sure = false;
}
$('btnPeople').onclick = () => { showPeople(); $('peopleBox').showModal(); };
$('btnForget').onclick = e => {
  const b = e.currentTarget;
  if (!b.sure) { b.sure = true; b.textContent = 'Tap again to forget all'; return; }
  [...things].forEach(forgetThing);
  people = []; store.set('smartcam.people', people); recheck(); showPeople();
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

/* ---------- ask Claude to name everything ---------- */

const ASK = `List every distinct object, surface and fixture you can see in this picture, including small, partly hidden and background things. Name each as exactly as the picture allows: the type ("anglepoise lamp", not "lamp"), species or breed for plants and animals, and brand or model when a logo or shape makes it clear. Use at most 40 entries, most prominent first.
Call any human simply "person". Never guess who someone is or describe their identity.
Reply with JSON only: {"scene":"one short plain sentence about the place","items":[{"name":"anglepoise lamp","box":[left,top,right,bottom]}]}
Box values are whole numbers from 0 to 1000, relative to the picture's width and height.`;
const ASK_ONE = `Say what the main object in the middle of this picture is, as exactly as the picture allows: type, species or breed, and brand or model when it is clear. If the main subject is a human, use the name "Person" and never guess who they are or describe their identity.
Reply with JSON only: {"name":"short everyday name, at most 5 words","about":"one or two plain sentences that help someone who has never seen it: what it is or does, and anything useful to know"}
If you cannot tell, use your best guess for the name and say so in "about".`;
$('cardAsk').onclick = async () => {
  const t = chosen, s = session;
  if (!t || !sample) return;
  const W = still.width, H = still.height, [x, y, w, h] = t.box, side = Math.min(Math.max(w * W, h * H) * 1.35, Math.max(W, H)), c = document.createElement('canvas');
  c.width = c.height = Math.min(900, Math.max(320, Math.round(side)));
  c.getContext('2d').drawImage(still, (x + w / 2) * W - side / 2, (y + h / 2) * H - side / 2, side, side, 0, 0, c.width, c.height);
  $('cardAsk').disabled = true; $('cardAbout').textContent = 'Asking Claude…'; $('cardMaybe').replaceChildren();
  try {
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
    const out = await sample.json([{ role: 'user', content: ASK_ONE }], { images: [blob] });
    if (s !== session) return;
    if (out?.name) { t.called = String(out.name).slice(0, 40); t.unsure = false; }
    t.about = String(out?.about || '').slice(0, 320);
  } catch (e) { claudeFailed(e); }
  finally { $('cardAsk').disabled = false; if (chosen === t) { drawCard(t); list(); } }
};
function claudeFailed(e) {
  if (e?.code === 'not_granted') { sample = null; $('btnAsk').hidden = $('cardAsk').hidden = true; toast('Asking Claude is turned off for this page.'); }
  else toast(e?.code === 'rate_limited' ? 'Claude is busy. Wait a minute and try again.' : 'Claude could not name this one. Try again.');
}
async function askClaude() {
  if (!sample) return;
  const s = session, k = Math.min(1, 1024 / Math.max(still.width, still.height)), c = document.createElement('canvas');
  c.width = still.width * k; c.height = still.height * k;
  c.getContext('2d').drawImage(still, 0, 0, c.width, c.height);
  $('btnAsk').disabled = true; document.body.classList.add('asking');
  try {
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
    const out = await sample.json([{ role: 'user', content: ASK }], { images: [blob] });
    if (s !== session) return;
    const items = (Array.isArray(out?.items) ? out.items : []).filter(i => i?.name && Array.isArray(i.box) && i.box.length === 4 && i.box.every(Number.isFinite)).slice(0, 40)
      .map(({ name, box }) => {
        const [l, t, r, b] = box.map(v => Math.min(1, Math.max(0, v / 1000)));
        return { name: String(name).trim().slice(0, 40), score: 0, box: [l, t, r - l, b - t] };
      }).filter(i => i.name && i.box[2] > 0.005 && i.box[3] > 0.005);
    if (!items.length) return toast('Claude did not find anything to name here.');
    tracks = tracks.filter(t => t.kind === 'face');
    putAway();
    for (const i of items) { const t = newTrack('thing', i, 9); t.called = i.name[0].toUpperCase() + i.name.slice(1); tracks.push(t); }
    still.found = null; sceneText = String(out.scene || '').slice(0, 200); list();
  } catch (e) {
    claudeFailed(e);
  } finally { $('btnAsk').disabled = false; document.body.classList.remove('asking'); }
}

/* ---------- save a labelled picture ---------- */

async function save() {
  const live = mode === 'live', w = live ? video.videoWidth : still.width, h = live ? video.videoHeight : still.height;
  if (!w) return;
  const c = document.createElement('canvas'), x = c.getContext('2d'), s = Math.max(w, h) / 1000;
  c.width = w; c.height = h;
  x.save(); if (live && mirror) { x.translate(w, 0); x.scale(-1, 1); }
  x.drawImage(live ? video : still, 0, 0, w, h); x.restore();
  const g = { vw: w / s, vh: h / s, w: w / s, h: h / s, x: 0, y: 0, flip: live && mirror }, taken = [];
  x.scale(s, s); x.font = '500 14px Sora, system-ui, sans-serif'; x.textBaseline = 'middle';
  const items = shown(), boxed = t => t.kind === 'face';
  for (const t of [...items].sort((a, b) => boxed(b) - boxed(a))) {
    const p = onView(t.box, g), name = nameOf(t), pad = boxed(t) ? 10 : 24, lw = x.measureText(name).width + pad + 12, at = labelSpot(p, lw, g, taken, boxed(t));
    if (boxed(t)) outline(x, p, FACE, { dashed: !t.who }); else if (!at) dot(x, ...middle(p, g));
    if (!at) continue;
    x.fillStyle = boxed(t) ? FACE : '#062a30d9'; x.beginPath(); x.roundRect(at[0], at[1], lw, LABEL_H, 14); x.fill();
    if (!boxed(t)) { x.fillStyle = ICE; x.beginPath(); x.arc(at[2] ? at[0] + lw - DOT_IN : at[0] + DOT_IN, at[1] + LABEL_H / 2, 3.5, 0, 7); x.fill(); }
    x.fillStyle = boxed(t) ? '#2a0d05' : '#fff'; x.fillText(name, at[0] + (at[2] ? 12 : pad), at[1] + LABEL_H / 2 + 1);
  }
  const data = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92)), filename = 'smart-camera.jpg';
  if (saver) { try { await saver.save({ filename, data }); } catch { toast('The picture was not saved.'); } return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(data); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- wiring ---------- */

$('btnCamera').onclick = () => startCamera();
$('btnPhoto').onclick = $('btnPick').onclick = () => $('file').click();
$('file').onchange = e => { openPhoto(e.target.files[0]); e.target.value = ''; };
$('btnShutter').onclick = shoot;
$('hero').onclick = async () => {
  const t = aim || guess;
  if (t && isSpot(t)) return shoot();
  if (t && t === guess) { const r = $('stage').getBoundingClientRect(); return tapped({ clientX: r.left + r.width / 2, clientY: r.top + (above + r.height - below) / 2 }); }
  if (t?.kind === 'face') openName(t); else if (t && isPerson(t)) shoot(); else if (t) inspect(t); };
$('btnFind').onclick = () => { $('findInput').value = ''; showWants(); $('findBox').showModal(); };
function showWants() {
  const q = $('findInput').value, found = matches(q);
  $('findList').replaceChildren(...found.map(w => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = w.name; b.className = w.own ? 'own' : ''; b.onclick = () => startHunt(w); li.append(b); return li;
  }));
  $('findNote').textContent = found.length ? '' : `I have no picture in mind for “${q.trim()}”. Try a simpler word, or teach it: tap the thing, then Teach its name.`;
}
$('findInput').oninput = showWants;
$('findForm').onsubmit = e => { e.preventDefault(); const w = matches($('findInput').value)[0]; if (w && $('findInput').value.trim()) startHunt(w); };
$('huntStop').onclick = endHunt;
$('remember').checked = keepSightings();
$('remember').onchange = e => { store.set('smartcam.remember', e.target.checked); if (!e.target.checked) { sightings = {}; store.set('smartcam.seen', sightings); } };
$('btnBack').onclick = back;
$('btnSettings').onclick = () => $('settingsBox').showModal();
$('btnExit').onclick = () => { $('settingsBox').close(); close(); };
$('btnFlip').onclick = () => { facing = mirror ? 'environment' : 'user'; startCamera(); };
$('btnSave').onclick = save;
$('btnAsk').onclick = askClaude;
$('btnSpeak').onchange = e => {
  talk = e.target.checked; said.clear();
  if (talk) say('Saying names'); else speechSynthesis.cancel();
};
$('sens').value = store.get('smartcam.sens', 48);
$('sens').oninput = () => {
  store.set('smartcam.sens', +$('sens').value);
  if (mode === 'still' && still.found) { tracks = tracks.filter(t => t.kind === 'face'); update('thing', tidy(still.found), true); list(); }
};
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); openPhoto(e.dataTransfer.files[0]); });

/* ---------- installing ---------- */

const hosted = !!window.claude?.use;
function offerInstall(go) {
  $('btnInstall').hidden = false;
  $('btnInstall').onclick = async () => { try { await go(); $('btnInstall').hidden = true; } catch { toast('It was not installed.'); } };
}
if (hosted) {
  $('btnSave').hidden = true;
  claude.use('downloads').then(d => { saver = d; $('btnSave').hidden = !d; }).catch(() => {});
  claude.use('desktop').then(async d => { if (await d?.install?.state() === 'available') offerInstall(() => d.install.request()); }).catch(() => {});
  claude.use('sample').then(async s => {
    if (!s || !(await s.limits()).images) return;
    sample = s; $('btnAsk').hidden = $('cardAsk').hidden = false;
    $('privacy').textContent = 'The live view stays on this device. “Name everything” and “Ask Claude” send that one picture to Claude.';
  }).catch(() => {});
} else {
  // The service worker keeps the app working offline, and locks the page down so it may use every processor core.
  // That needs one quick reload on the very first visit, before the camera is started.
  const fresh = () => { if (mode === 'start' && !self.crossOriginIsolated && !sessionStorage.getItem('smartcam.fresh')) { sessionStorage.setItem('smartcam.fresh', 1); location.reload(); } };
  if (navigator.serviceWorker) {
    // Later on, a change of service worker means a new version has arrived.
    const had = !!navigator.serviceWorker.controller, began = Date.now();
    if (had) fresh();
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!had) fresh(); else if (mode === 'start' || Date.now() - began < 6000) location.reload(); else toast('A new version is ready. Close the app and open it again.', 9000);
    }, { once: true });
    navigator.serviceWorker.register('sw.js').then(r => document.addEventListener('visibilitychange', () => { if (!document.hidden) r.update().catch(() => {}); })).catch(() => {});
  }
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); offerInstall(() => e.prompt()); });
  addEventListener('appinstalled', () => { $('btnInstall').hidden = true; });
  const apple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (apple && !navigator.standalone) { $('installHelp').hidden = false; $('installHelp').textContent = 'To install: tap Share in Safari, then Add to Home Screen.'; }
}

// The drawing on the start screen: a frame that visits each thing and names it.
const stops = [...document.querySelectorAll('#stops [data-at]')];
let stop = 0;
function visit() {
  if (mode !== 'start') return;
  const el = stops[stop++ % stops.length], [x, y, w, h] = el.dataset.at.split(' ').map(Number), roam = $('roam'), said = $('roamName');
  for (const e of stops) e.classList.toggle('on', e === el);
  $('scene1').classList.toggle('face', 'face' in el.dataset);
  Object.assign(roam.style, { x: x + 'px', y: y + 'px', width: w + 'px', height: h + 'px' });
  said.textContent = el.dataset.name; said.style.transform = `translate(${x + w / 2}px,${y - 22}px)`;
}
visit(); setInterval(visit, 2100);

setMode('start'); draw(0);
// Open straight into the camera when it was allowed before, or when claude.ai reloaded the page to allow it.
(async () => {
  let asked = 0, allowed = false;
  try { asked = +sessionStorage.getItem('smartcam.start'); sessionStorage.removeItem('smartcam.start'); } catch {}
  if (store.get('smartcam.used', false)) try { allowed = (await navigator.permissions.query({ name: 'camera' })).state === 'granted'; } catch {}
  if (mode === 'start' && (allowed || (asked && Date.now() - asked < 60000))) startCamera(true);
})();
