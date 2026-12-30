// 大字相机: the large-print Chinese app. It names what the camera sees, reads printed words, and says both aloud.
// It shares the finding engine (../things-worker.js), models and libraries with the English app one folder up.
import { THING_NAMES, FINE_NAMES, NO_BRAND, PERSON } from '../names.js';
import { BRANDS } from '../brands.js';
import { TYPES } from '../types.js';
import { NAMES, PLACES, BRAND_NAMES, MAKES, PRINTED, HOME } from './names.js';
import { TRADITIONAL } from './traditional.js';

const $ = id => document.getElementById(id);
const video = $('video'), still = $('still'), overlay = $('overlay'), pen = overlay.getContext('2d');
const FACE_LIMIT = 0.5;      // largest face distance that still counts as the same person
const FACE_GAP = 0.04;       // the best match must beat the next person by this much
const THING_LIMIT = 0.87;    // how alike two fingerprints must be to count as the same taught thing
const PRINT = 768;           // numbers in a fingerprint
const MIN_SCORE = 0.46;      // how sure the finder must be before a thing is named
const MOST_LABELS = 6;       // more than this on the picture is hard to read
let totalBytes = 35.7e6;     // a first guess; grows if the graphics files are the ones needed
const MORE_BYTES = 103.8e6;  // what follows in the background: exact names, reading, faces
const PLANT_BYTES = 68.6e6;  // and last, the plant expert

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('dazi.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dazi.' + k, JSON.stringify(v)); return true; } catch { return false; } },
};

/* ---------- words ---------- */

const region = navigator.languages?.find(l => /^(zh|yue)/i.test(l)) || '';
const choice = {
  script: store.get('script', /Hant|TW|HK|MO|yue/i.test(region) ? 't' : 's'),
  voice: store.get('voice', /HK|MO|yue/i.test(region) ? 'zh-HK' : 'zh-CN'),
  rate: store.get('rate', '0.750'), size: store.get('size', '1'),
};
// Every word on screen is written here in simplified characters and shown in the chosen ones.
const _ = s => choice.script === 't' ? TRADITIONAL[s] ?? s : s;
const zhName = name => _(NAMES[name.toLowerCase()] || (name.endsWith(' car') && MAKES[name.slice(0, -4)] ? MAKES[name.slice(0, -4)] + '汽车' : name));
const zhBrand = name => _(BRAND_NAMES[name] || name);
const latin = s => /[A-Za-z0-9]/.test(s);
const joined = (a, b) => a + (latin(a.at(-1)) || latin(b[0]) ? ' ' : '') + b;
function dress() {
  document.documentElement.lang = choice.script === 't' ? 'zh-Hant' : 'zh-Hans';
  document.documentElement.style.setProperty('--k', choice.size);
  document.title = _('大字相机');
  for (const e of document.querySelectorAll('[data-t]')) { e.dataset.t ||= e.textContent; e.textContent = _(e.dataset.t); }
  for (const e of document.querySelectorAll('[data-p]')) { e.dataset.q ||= e.dataset.p; e.placeholder = _(e.dataset.q); }
  for (const e of document.querySelectorAll('[data-l]')) { e.dataset.m ||= e.dataset.l; e.ariaLabel = _(e.dataset.m); }
  for (const p of document.querySelectorAll('.pick')) for (const b of p.children) b.ariaPressed = String(choice[p.dataset.set] === b.dataset.v);
  installHelp(); talkButtons(); listKey = ''; if (mode !== 'start') { showPlace(); showMore(); list(); }
}

/* ---------- speaking ---------- */

// The voices are the ones built into the device, so nothing is sent anywhere.
const canTalk = !!window.speechSynthesis;
const ODD = /Eddy|Flo|Grand|Reed|Rocko|Sandy|Shelley|Bahh|Bells|Boing|Bubbles|Cellos|Wobble|Fred|Jester|Organ|Superstar|Trinoids|Whisper|Zarvox/i;
function voiceFor(lang) {
  const wanted = lang === 'zh-HK' ? [/^(zh-hk|yue)/i] : [/^(zh-cn|cmn)/i, /^zh-(hans|sg)/i, /^zh(-tw)?$/i];
  const all = speechSynthesis.getVoices().map(v => [v, v.lang.replace('_', '-')]);
  for (const w of wanted) {
    const fit = all.filter(([, l]) => w.test(l)).map(([v]) => v), rank = v => (ODD.test(v.name) ? 4 : 0) - (/premium|enhanced|优化|優化|高音质|高音質/i.test(v.name) ? 2 : 0) - (v.localService ? 1 : 0);
    if (fit.length) return fit.sort((a, b) => rank(a) - rank(b))[0];
  }
  return null;
}
let queue = [], talking = false, turn = 0, warned = false;
// parts: what to say, one after another. onPart hears which one is being said, and null at the end.
function say(parts, onPart = () => {}) {
  if (!canTalk) { toast(_('这台设备不能朗读。')); return; }
  hush();
  const mine = ++turn, voice = voiceFor(choice.voice);
  queue = [].concat(parts).filter(Boolean).map((text, i) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = choice.voice; if (voice) u.voice = voice; u.rate = +choice.rate; u.volume = 1;
    u.onstart = () => { if (mine === turn) onPart(i); };
    u.onend = u.onerror = () => { if (mine === turn && i === queue.length - 1) { talking = false; onPart(null); talkButtons(); } };
    return u;
  });
  if (!queue.length) return;
  talking = true; talkButtons(); silentSince = 0;
  for (const u of queue) speechSynthesis.speak(u);
  if (!voice && !warned && speechSynthesis.getVoices().length) { warned = true; toast(_(choice.voice === 'zh-HK' ? '这台设备还没有粤语声音。请到系统的“设置 → 辅助功能 → 朗读内容 → 声音”里下载。' : '这台设备还没有中文声音。请到系统的“设置 → 辅助功能 → 朗读内容 → 声音”里下载。'), 9000); }
}
function hush() { turn++; if (canTalk) speechSynthesis.cancel(); talking = false; for (const b of document.querySelectorAll('#lines .now')) b.classList.remove('now'); talkButtons(); }
// Some devices forget to report the end, so check now and then.
let silentSince = 0;
setInterval(() => { if (!talking) return; if (speechSynthesis.speaking || speechSynthesis.pending) silentSince = 0; else if (++silentSince > 3) { talking = false; talkButtons(); } }, 500);
function talkButtons() { for (const [b, word] of [['btnTalk', '朗读'], ['pageTalk', '朗读全部']]) $(b).lastElementChild.textContent = _(talking ? '停止' : word); }
speechSynthesis?.addEventListener?.('voiceschanged', () => {});
document.addEventListener('visibilitychange', () => { if (document.hidden && talking) hush(); });
addEventListener('pagehide', () => { if (canTalk) speechSynthesis.cancel(); });

let people = store.get('people', []);     // [{id, name, thumb, faces:[[128 numbers]]}]
let things = store.get('things', []);     // [{id, name, thumb, prints:[text]}], taught by the person
let tracks = [], nextId = 1, stream = null, facing = 'environment', mirror = false;
let mode = 'start', ready = null, worker = null, job = 0, naming = null;
let sightings = store.get('seen', {});     // where each taught thing was last seen: { id: { at, place, pic } }
let session = 0, spot = null, aim = null, auto = store.get('auto', false);
let smart = null, facesUp = null, smartOn = false, facesOn = false, plantsOn = false;     // the background half: promises, and whether they are in

const setMode = m => {
  mode = m; document.body.dataset.mode = m;
  $('start').hidden = m !== 'start'; $('page').hidden = m !== 'page'; $('stage').hidden = m === 'start' || m === 'page';
  spot = aim = guess = null;
};
let toastTimer;
function toast(text, ms = 5000) {
  $('toast').textContent = text; $('toast').classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('on'), ms);
}

/* ---------- loading the models ---------- */

let gotBytes = 0, moreBytes = 0, plantBytes = 0;
function progress(n) {
  gotBytes += n;
  list();
}
function moreProgress(n) {
  moreBytes += n;
  if (ready && !$('stage').classList.contains('waiting')) showMore();
}
function showMore() {
  const p = Math.min(1, moreBytes / MORE_BYTES), done = smartOn && facesOn;
  $('stage').classList.toggle('whole', done);
  $('more').textContent = done ? plantsOn || plantsNever ? '' : _('认花草的功能正在下载：') + Math.min(99, Math.floor(plantBytes / PLANT_BYTES * 100)) + '%' : _('识字和详细名称正在下载：') + Math.min(99, Math.floor(p * 100)) + '%';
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
  worker = new Worker(new URL('../things-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'size') { totalBytes = data.n; return; }
    if (data.type === 'bytes') return progress(data.n);
    if (data.type === 'more') return moreProgress(data.n);
    if (data.type === 'plants') { plantBytes += data.n; return moreProgress(0); }
    const w = waiting.get(data.job); waiting.delete(data.job);
    if (data.type === 'done') w?.ok(data.result); else w?.no(new Error(data.message));
  };
  let result;
  try { result = await Promise.race([ask('init', { noGpu, oneCore, chinese: { brands: PRINTED, home: HOME } }), new Promise((_, no) => { worker.onerror = e => no(new Error(e.message || 'The object finder did not start')); })]); }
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
    catch (e) { console.warn('Brands and exact names did not load yet:', e); if (worker !== mine) return; await freshen(e).catch(() => {}); $('more').textContent = _('没有网络，识字功能连上网再下载'); await nap(wait); }
  }
}
// Last of all the plant expert, so that everything else is ready sooner.
let plantsNever = false;
async function loadPlants() {
  const mine = worker;
  for (let wait = 4000; worker === mine && !plantsOn; wait = Math.min(60000, wait * 2)) {
    try { await ask('fetchPlants'); await ask('openPlants'); plantsOn = true; for (const t of tracks) if (GREEN.has(t.name)) t.looks = 0; if (mode === 'live') guess = hunch = null; showMore(); return; }
    catch (e) {
      console.warn('The plant expert did not load yet:', e); plantBytes = 0;
      if (/wrong answers/.test(e.message)) { plantsNever = true; return showMore(); }
      await freshen(e).catch(() => {}); if (smartOn && facesOn) $('more').textContent = _('没有网络，认花草的功能连上网再下载'); await nap(wait);
    }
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
    loadScript('../lib/face-api.js').then(() => moreProgress(1333943)),
    ...parts.flatMap(p => [`${p}_model-weights_manifest.json`, `${p}_model.bin`]).map(async f => files.set(f, await fetchCounted('../models/' + f))),
  ]);
  const { nets, tf, env } = faceapi;
  env.monkeyPatch({
    createCanvasElement: () => document.createElement('canvas'), createImageElement: () => document.createElement('img'),
    fetch: async url => new Response(files.get(String(url).split('/').pop())),
  });
  try { await tf.setBackend('webgl'); } catch { await tf.setBackend('cpu'); }
  await tf.ready();
  await Promise.all([nets.ssdMobilenetv1, nets.faceLandmark68Net, nets.faceRecognitionNet].map(n => n.loadFromUri('../models')));
}
function load() {
  if (ready) return ready;
  $('stage').classList.add('waiting');
  ready = loadThings();
  ready.then(() => { $('stage').classList.remove('waiting'); listKey = ''; list(); showMore(); smart = loadSmart(); smart.then(loadPlants); facesUp ??= loadFacesKept(); }, e => {
    ready = null; gotBytes = 0; worker?.terminate(); worker = null;
    $('stage').classList.remove('waiting');
    console.warn(e); toast(_('没准备好。请看看网络通不通，再点“开始”。'), 12000); if (mode === 'live') close();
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

// One object can come back twice, under two names or from two close-ups; keep the surer one.
function tidy(found) {
  const keep = [];
  for (const f of found.filter(f => f.score >= (hunt?.classes.has(f.name) || hunt?.parents.has(f.name) ? 0.3 : MIN_SCORE)).sort((a, b) => b.score - a.score))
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
  for (const { id, print, name, exact, maybe, brand, words, plant } of seen) {
    const t = tracks.find(t => t.id === id);
    if (!t) continue;
    t.print = print; t.better = name; t.exact = exact; t.studied ||= instant; t.maybe = maybe; t.looks++; t.lookedAt = performance.now();
    if (words) t.words = words;
    // A plant's own expert outranks the general one. Its looks add up too.
    if (plant) { t.plant = plant; t.leaf = { print: plant.leaf, n: Math.min(8, (t.leaf?.n || 0) + 1) }; t.exact = null; } else if (!GREEN.has(name)) t.plant = null;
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
const GREEN = new Set([24, 26]);     // flower, plant
const asLook = (t, read) => ({ plant: plantsOn && (t === aim || t === chosen), leaf: t.leaf, id: t.id, box: t.box, name: t.name, near: t.near, print: t.print, n: Math.min(t.looks, mode === 'still' ? 1 : 5), read });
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
// A tablet shows only the middle of a wide picture: search what is on screen, at full detail.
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
  return { id: 0, any: true, plant: plantsOn, read, box: [Math.max(0, x - w / 2), Math.max(0, y - h / 2), w, h] };
}
function takeGuess(look, seen) {
  if (aim || !seen || hunt) return;
  // A name is said when two looks in a row agree, or one is very clear. Printed brands are believed at once and kept while looking.
  const leaf = seen.plant, name = leaf ? leaf.latin || 'Plant' : seen.clear ? seen.exact : null, agreed = name && (name === hunch || (leaf ? leaf.sure > 0.9 : seen.sure > 0.15)), print = seen.brand?.how === 'print' ? seen.brand : null, now = performance.now();
  hunch = name;
  if (guess && now - guess.seenAt > 4000) guess = null;
  if (!agreed && !print) return;
  guess ??= newTrack('guess', { name: 'Something', box: look.box, score: 1 }, 9);
  if (agreed) { guess.plant = leaf || null; guess.name = leaf ? 'Plant' : name; guess.exact = leaf ? null : name; }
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
  if (place) p.textContent = _(PLACES[place] || place);
}

/* ---------- finding one thing the person asks for ---------- */

// hunt: { name, zh, thing, who, classes, parents, brand, row, box, seenAt, found }. Things with the same Chinese name count as one.
let hunt = null, seekStep = 0;
const wants = (() => {
  const all = new Map(), add = (name, row, cls, parents = []) => {
    const zh = NAMES[name.toLowerCase()] || name, w = all.get(zh) || { zh, classes: new Set(), parents: new Set(), row };
    if (cls) w.classes.add(cls);
    for (const p of parents) w.parents.add(p);
    all.set(zh, w);
  };
  THING_NAMES.forEach((name, i) => { if (i > PERSON) add(name, i, i); });
  FINE_NAMES.forEach((name, i) => add(name, THING_NAMES.length + i));
  let row = THING_NAMES.length + FINE_NAMES.length + 2 * BRANDS.length;
  for (const { of, names, makes } of TYPES) for (const name of names || makes.flatMap(m => m[1])) add(name, row++, 0, of);
  for (const [name, of] of HOME) add(name, row++, 0, of);
  for (const b of new Set([...BRANDS, ...PRINTED.map(p => p[1])])) { const zh = BRAND_NAMES[b] || b; if (!all.has(zh)) all.set(zh, { zh, classes: new Set(), parents: new Set(), brand: b }); }
  return [...all.values()];
})();
const OFTEN = ['钥匙', '手机', '眼镜', '钱包', '遥控器', '药瓶', '杯子', '拐杖', '雨伞', '助听器', '手提包', '帽子'];
const mine = () => [...things.map(t => ({ name: t.name, thing: t.id, classes: new Set(), parents: new Set(), own: true })), ...people.map(p => ({ name: p.name, who: p.id, classes: new Set(), parents: new Set(), own: true }))];
const named = w => ({ ...w, name: _(w.zh) });
function matches(text) {
  const q = text.trim().toLowerCase().replace(/^我的|^找/, '');
  if (!q) return [...mine(), ...OFTEN.map(n => wants.find(w => w.zh === n)).filter(Boolean).map(named)].slice(0, 12);
  const rank = (n, z = n) => Math.min(...[n, z].map(x => x.toLowerCase()).map(x => x === q ? 0 : x.startsWith(q) || x.endsWith(q) ? 1 : x.includes(q) ? 2 : 9));
  return [...mine().map(w => [w, rank(w.name) - 0.5]), ...wants.map(w => [w, rank(w.zh, _(w.zh))])].filter(m => m[1] < 9).sort((a, b) => a[1] - b[1] || (a[0].name || a[0].zh).length - (b[0].name || b[0].zh).length).slice(0, 9).map(([w]) => w.own ? w : named(w));
}
function startHunt(w) {
  $('findBox').close();
  hunt = { ...w, box: null, seenAt: 0, found: false }; seekStep = 0;
  document.body.classList.add('hunting'); showPlace();
  aim = guess = null; listKey = ''; list(); say(`${_('正在找')}${hunt.name}。${huntHint()}。`);
}
function endHunt() { hunt = null; document.body.classList.remove('hunting'); showPlace(); listKey = ''; list(); }
// Is this the thing being looked for?
function isWanted(t) {
  if (!hunt) return false;
  if (hunt.thing) return t.mine === hunt.thing;
  if (hunt.who) return t.who === hunt.who;
  if (hunt.brand) return t.brand?.name === hunt.brand;
  if (t.kind !== 'thing') return false;
  const same = n => (NAMES[String(n).toLowerCase()] || n) === hunt.zh;
  return hunt.classes.has(t.name) || hunt.classes.has(t.better) || (!!t.exact && same(t.exact));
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
  if (hunt.box && !hunt.found && hunt.seenAt === now) { hunt.found = true; navigator.vibrate?.([40, 60, 40]); say(`${_('找到了！')}${hunt.name}${_('在这里。')}`); }
  if (hunt.found && now - hunt.seenAt > 12000) { hunt.found = false; hunt.box = null; }
}
const wantedNow = () => hunt && (tracks.find(t => t === huntSpot) || tracks.filter(t => isWanted(t) && t.hits > 1).sort((a, b) => a.missed - b.missed || b.score - a.score)[0]);

/* ---------- where the person's own things were last seen ---------- */

const keepSightings = () => store.get('remember', true);
function ago(ms) {
  const m = Math.round(ms / 60000), h = Math.round(m / 60), d = Math.round(h / 24);
  return m < 2 ? _('刚才') : m < 60 ? m + _('分钟前') : h < 24 ? h + _('小时前') : d + _('天前');
}
const lastSeen = id => { const s = sightings[id]; return s ? (s.place ? _(PLACES[s.place] || s.place) + '，' : '') + ago(Date.now() - s.at) : ''; };
function noteSightings() {
  if (!things.length || !keepSightings()) return;
  let any = false;
  for (const t of tracks) {
    const old = sightings[t.mine];
    if (!t.mine || t.missed || t.hits < 5 || (old && Date.now() - old.at < 20000)) continue;
    // A small picture of the surroundings, with the thing ringed.
    const src = frame(360), c = document.createElement('canvas'), p = c.getContext('2d'), [x, y, w, h] = t.box;
    c.width = src.width; c.height = src.height; p.drawImage(src, 0, 0);
    outline(p, [x * c.width - 3, y * c.height - 3, w * c.width + 6, h * c.height + 6], ICE, { s: 0.8 });
    sightings[t.mine] = { at: Date.now(), place, pic: c.toDataURL('image/jpeg', 0.6) }; any = true;
  }
  if (any) store.set('seen', sightings);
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

/* ---------- what things are called ---------- */

const isSpot = t => t.kind === 'spot';
const isPerson = t => t.name === PERSON;
const person = t => t.who && people.find(p => p.id === t.who);
const plain = t => zhName(typeof t.name === 'number' ? THING_NAMES[t.better ?? t.name] : t.name);
const given = t => things.find(x => x.id === t.mine)?.name;
// Plants come from the plant expert with both kinds of characters: [simplified, traditional].
const ofPair = p => p[choice.script === 't' ? 1 : 0] || p[0];
const plantName = p => p.level === 'kind' ? ofPair(p.name) : ofPair(p.name) + _(p.level === 'genus' ? '类植物' : '植物');
const plantGuesses = t => (t.plant?.maybe || []).map(m => ofPair(m.name)).filter((n, i, all) => n !== nameOf(t) && all.indexOf(n) === i);
// 'yes' for a poisonous plant, 'maybe' when one of the likely ones is.
const poison = t => !t?.plant || t.mine || t.notPlant ? '' : t.plant.level && t.plant.toxic ? 'yes' : t.plant.maybe.some(m => m.toxic && m.share > 0.08) ? 'maybe' : '';
const POISON = { yes: '有毒，不要入口', maybe: '可能有毒，不要入口' };
const NEW_FACE = '还没存名字的人';
const nameOf = t => {
  if (t.kind === 'face') return person(t)?.name || _(NEW_FACE);
  if (isSpot(t)) return hunt?.name || '';
  if (given(t)) return given(t);
  if (t.plant?.level) return plantName(t.plant);
  if (t.plant && t.name === 'Something') return _('花草');
  const name = t.exact ? zhName(t.exact) : plain(t), brand = t.brand && zhBrand(t.brand.name);
  if (brand && t.name === 'Something' && !t.exact) return brand;
  return brand && !name.includes(brand) && !zhName(t.exact || '').startsWith(brand) ? joined(brand, name) : name;
};
const bare = w => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const saysOn = t => (t.words || []).filter(w => !t.brand || (bare(w) !== bare(t.brand.name) && bare(w) !== bare(zhBrand(t.brand.name))));
// Close, but not sure enough to say so outright.
const perhaps = t => t.plant ? (t.plant.level || t.mine ? '' : plantGuesses(t)[0] || '') : t.kind === 'thing' && !t.exact && !t.mine && t.looks > 1 && t.maybe[0] ? zhName(t.maybe[0]) : '';
// The second line under a name.
function moreAbout(t) {
  if (t.kind === 'face') return person(t) ? '' : _('点一下脸，可以存名字');
  if (t.plant?.level && !t.mine) return poison(t) ? '' : t.plant.level === 'kind' ? ofPair(t.plant.family) : _('具体品种还不能确定');
  if (t.plant && !t.mine && t === chosen) return _(plantGuesses(t).length ? '拿不准，可能是下面几种' : '拿不准，请靠近花或叶子再试');
  const says = saysOn(t), maybe = perhaps(t);
  if (says.length) return `${_('上面写着：')}${says.join(' ').slice(0, 40)}`;
  if (maybe && maybe !== nameOf(t) && t !== chosen) return `${_('可能是')}${maybe}`;
  return t.exact && !t.mine && t !== guess && !zhName(t.exact).includes(plain(t)) && typeof t.name === 'number' ? `${_('种类：')}${plain(t)}` : '';
}
// The same, as a person would say it.
function spoken(t) {
  if (t.kind === 'face') return person(t) ? `${_('这是')}${person(t).name}。` : _('这个人还没有存名字。');
  if (t.notPlant) return _('这不像花草。请对准一株花草，再试一次。');
  if (t.unsure) return _('这个我认不准。');
  if (t.plant && !t.mine) {
    const p = t.plant, warn = { yes: _('这种植物有毒，不要入口。'), maybe: _('它可能有毒，不要入口。') }[poison(t)] || '', guesses = plantGuesses(t).slice(0, 2);
    if (p.level) return `${_('这是')}${plantName(p)}` + (p.level === 'kind' ? `${ofPair(p.family) ? '，' + ofPair(p.family) : ''}。` : `。${_('具体品种还不能确定')}。`) + warn;
    if (guesses.length) return `${_('这种花草我拿不准。')}${_('可能是')}${guesses.join(_('，也可能是'))}。` + warn;
  }
  const says = saysOn(t), maybe = perhaps(t);
  return `${_('这是')}${nameOf(t)}。` + (says.length ? `${_('上面写着：')}${says.join('，')}。` : maybe && maybe !== nameOf(t) ? `${_('可能是')}${maybe}。` : '');
}

/* ---------- drawing ---------- */

const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize);
let above = 90, unit = 28;
function measure() { above = $('top').offsetHeight; unit = rem(); for (const el of tags.values()) el.w = 0; }
function geometry() {
  const vw = $('view').clientWidth, vh = $('view').clientHeight, held = mode === 'still';
  const src = held ? [still.width, still.height] : [video.videoWidth, video.videoHeight];
  const k = (held ? Math.min : Math.max)(vw / (src[0] || 1), vh / (src[1] || 1));
  const w = src[0] * k, h = src[1] * k;
  return { vw, vh, w, h, x: (vw - w) / 2, y: (vh - h) / 2, flip: mirror && mode === 'live', above, below: 0 };
}
const onView = (b, g) => [g.x + (g.flip ? 1 - b[0] - b[2] : b[0]) * g.w, g.y + b[1] * g.h, b[2] * g.w, b[3] * g.h];
// A tablet shows only part of the camera picture; skip things that are mostly cut off.
function onScreen(b, g) {
  const [x, y, w, h] = onView(b, g);
  const w2 = Math.min(x + w, g.vw) - Math.max(x, 0), h2 = Math.min(y + h, g.vh) - Math.max(y, 0);
  return w2 > 0 && h2 > 0 && w2 * h2 > 0.35 * w * h;
}
// What deserves a label: faces, then the clearest and biggest things, minus the body of anyone whose face is already framed.
function shown() {
  const g = geometry(), worth = t => t.score * Math.sqrt(t.box[2] * t.box[3]) * (tags.has(t.id) ? 1.3 : 1) * (t === aim || t === chosen || t.mine ? 9 : 1);
  const faces = tracks.filter(t => t.kind === 'face' && t.hits > 1);
  return [...faces, ...tracks.filter(isSpot), ...tracks.filter(t => t.kind === 'thing' && t.hits > 1 && onScreen(t.box, g) && !(isPerson(t) && faces.some(f => inside(f.box, t.box)))).sort((a, b) => worth(b) - worth(a)).slice(0, mode === 'still' ? 12 : MOST_LABELS)];
}

const FACE = '#ff9a7d', ICE = '#a8f0ff';
function outline(c, [x, y, w, h], colour, { s = 1, dashed = false } = {}) {
  const r = Math.min(26 * s, w * 0.24, h * 0.24);
  c.lineCap = 'round'; c.shadowColor = '#02161a'; c.shadowBlur = 8 * s; c.setLineDash(dashed ? [10 * s, 11 * s] : []);
  c.strokeStyle = '#02161a'; c.lineWidth = 7 * s; c.beginPath(); c.roundRect(x, y, w, h, r); c.stroke();
  c.strokeStyle = colour; c.lineWidth = 4 * s; c.stroke();
  c.setLineDash([]); c.shadowBlur = 0;
}
const middle = ([x, y, w, h], g) => [Math.min(Math.max(x + w / 2, 10), g.vw - 10), Math.min(Math.max(y + h / 2, g.above + 10), g.vh - 10)];
// A place for each name on its thing, without two names on top of each other. No room means no label.
function labelSpot(box, lw, g, taken, framed, t = {}) {
  const [x, y, w, h] = box, [cx, cy] = middle(box, g), H = 1.7 * unit, lo = 4, hi = g.vh - H - 6;
  const X = Math.max(6, Math.min(cx - lw / 2, g.vw - lw - 6));
  const tries = framed ? [[x, y - H - 8], [x, y + h + 8], [x + 10, y + 10], [x + 10, y + h - H - 10]] : [0, -0.25, 0.25, -0.42, 0.42].map(k => [X, cy + k * h - H / 2]);
  const fits = ([X, Y]) => X >= 4 && X + lw <= g.vw - 4 && Y >= lo && Y <= hi && (Y > g.above || (X > topLeft && X + lw < g.vw - topRight)) && !taken.some(r => X < r[0] + r[2] + 8 && X + lw + 8 > r[0] && Y < r[1] + r[3] + 8 && Y + H + 8 > r[1]);
  const side = tries[t.side] && fits(tries[t.side]) ? t.side : tries.findIndex(fits);
  t.side = side;
  const at = tries[side] || (framed ? [Math.max(6, Math.min(x, g.vw - lw - 6)), Math.max(g.above, Math.min(y - H - 8, hi))] : null);
  if (at) taken.push([at[0], at[1], lw, H]);
  return at;
}
let topLeft = 999, topRight = 999;
const tags = new Map();
function tagFor(t) {
  let el = tags.get(t.id);
  if (!el) {
    el = document.createElement('button');
    el.type = 'button'; if (t.kind === 'face') el.className = 'face';
    el.onclick = () => t.kind === 'face' ? openFace(t) : isSpot(t) ? null : inspect(t);
    $('labels').append(el); tags.set(t.id, el);
  }
  const name = t.kind === 'face' && !person(t) ? _('存名字') : nameOf(t);
  el.classList.toggle('mine', !!t.mine);
  if (el.textContent !== name || !el.w) { el.textContent = name; el.w = el.offsetWidth; }
  return el;
}
// The thing being aimed at: nearest the middle, small things in front of big ones. It only changes when another is clearly nearer.
let aimedAt = 0, wanted = null, wantedAt = 0, ring = null;
function takeAim(items, g) {
  const cx = g.vw / 2, cy = g.vh / 2, reach = Math.min(g.vw, g.vh) / 2;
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
  if (held && best && cost(aim) - low < 0.12) { wanted = null; return; }
  if (held && wanted !== best) { wanted = best; wantedAt = now; return; }
  if (held && now - wantedAt < 350) return;       // a little slower than the eye, so the big name does not flicker
  aim = best; aimedAt = now; wanted = null; listKey = ''; list();
}
const framed = t => t.kind === 'face' || t === chosen;
function draw() {
  requestAnimationFrame(draw);
  if (mode !== 'live' && mode !== 'still') { for (const el of tags.values()) el.remove(); tags.clear(); return; }
  if (mode === 'live') follow();
  const g = geometry(), r = Math.min(2, devicePixelRatio || 1);
  if (overlay.width !== Math.round(g.vw * r) || overlay.height !== Math.round(g.vh * r)) { overlay.width = Math.round(g.vw * r); overlay.height = Math.round(g.vh * r); measure(); }
  topLeft = $('btnSettings').offsetWidth + unit; topRight = place && !hunt ? $('place').offsetWidth + unit : 0;
  pen.setTransform(r, 0, 0, r, 0, 0); pen.clearRect(0, 0, g.vw, g.vh);
  const items = shown(), alive = new Set();
  for (const t of items) for (let i = 0; i < 4; i++) t.at[i] += (t.box[i] - t.at[i]) * (mode === 'still' ? 1 : 0.22);
  if (mode === 'live') takeAim(items, g);
  const lit = mode === 'live' ? aim || guess : chosen, seen = items.filter(t => t !== lit && !(mode === 'still' && chosen)), taken = [];
  if (lit && (lit === guess || items.includes(lit))) {
    // One frame that glides from thing to thing. Its name is the big one below the picture.
    const to = onView(lit.at, g), pad = 8;
    to[0] -= pad; to[1] -= pad; to[2] += pad * 2; to[3] += pad * 2;
    ring = ring ? ring.map((v, i) => v + (to[i] - v) * (calm ? 1 : 0.22)) : to;
    outline(pen, ring, lit.kind === 'face' ? FACE : ICE);
  } else ring = null;
  if (mode === 'live' && slipped()) pointTo(onView(hunt.box, g), g);
  for (const t of seen.sort((a, b) => framed(b) - framed(a))) {
    const p = onView(t.at, g), el = tagFor(t);
    alive.add(t.id); el.classList.toggle('dim', !!hunt);
    const at = labelSpot(p, el.w, g, taken, framed(t), t);
    if (t.kind === 'face') outline(pen, p, FACE, { dashed: !t.who });
    el.style.visibility = at ? '' : 'hidden';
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
  const cx = g.vw / 2, cy = g.vh / 2, dx = x + w / 2 - cx, dy = y + h / 2 - cy, mx = g.vw / 2 - 60, my = g.vh / 2 - 60;
  const k = Math.min(mx / Math.abs(dx || 1), my / Math.abs(dy || 1));
  pen.save(); pen.translate(cx + dx * k, cy + dy * k); pen.rotate(Math.atan2(dy, dx)); pen.scale(2.1, 2.1);
  pen.fillStyle = '#ffc845'; pen.beginPath(); pen.arc(0, 0, 22, 0, 7); pen.fill();
  pen.strokeStyle = '#1f1500'; pen.lineWidth = 3.5; pen.lineCap = pen.lineJoin = 'round'; pen.beginPath(); pen.moveTo(-9, 0); pen.lineTo(10, 0); pen.moveTo(2, -8); pen.lineTo(10, 0); pen.lineTo(2, 8); pen.stroke(); pen.restore();
}
const calm = matchMedia('(prefers-reduced-motion:reduce)').matches;

let listKey = '', saidKey = '', saidAt = 0, steady = '', steadyAt = 0;
const huntHint = () => !smartOn && !hunt.classes.size ? _('还在准备，请稍等') : hunt.thing && sightings[hunt.thing] ? _('上次看到：') + lastSeen(hunt.thing) : _('请慢慢转一圈');
// The big words below the picture: the name of whatever the camera is pointed at.
function hero() {
  const waitingNow = $('stage').classList.contains('waiting'), t = mode === 'still' ? chosen : aim || guess;
  const [name, about] = waitingNow ? [`${Math.min(99, Math.floor(gotBytes / totalBytes * 100))}%`, _('正在准备，只有第一次要等')]
    : mode === 'still' ? t ? [t.notPlant ? _('这不像花草') : t.unsure ? _('这个我认不准') : nameOf(t), t.pending ? _('正在仔细看…') : t.notPlant ? _('请对准一株花草，再试一次') : t.unsure ? _('可以点“起名字”告诉我') : moreAbout(t)] : [_(looking ? '正在看…' : '没认出来'), looking ? '' : _('请靠近一点，再试一次')]
    : hunt && (slipped() || !t) ? hunt.found && hunt.box ? [hunt.name, _(slipped() ? '跟着箭头转回去' : '刚才就在这里')] : [_('正在找') + hunt.name, huntHint()]
    : t ? [nameOf(t), hunt ? _('找到了！') : moreAbout(t)] : [_(ready ? '请对准一样东西' : ''), ''];
  $('hero').disabled = !t || waitingNow || mode === 'still';
  if ($('heroName').textContent !== name) { $('heroName').textContent = name; $('heroName').className = [...name].length > 14 ? 'longer' : [...name].length > 8 ? 'long' : [...name].length < 5 ? 'short' : ''; }
  $('heroAbout').textContent = about;
  if (!t || !(mode === 'still') || t.mine) $('maybe').replaceChildren();
  const harm = poison(t);
  $('poison').hidden = !harm; $('poison').textContent = _(POISON[harm] || '');
  $('care').hidden = !(mode === 'still' && t?.plant && !t.mine && !t.notPlant);
  document.body.classList.toggle('leaf', !$('care').hidden);
  // Said by itself, if that is switched on, once the name has settled.
  if (!auto || mode !== 'live' || hunt || waitingNow || document.querySelector('dialog[open]')) return;
  const now = performance.now();
  if (name !== steady) { steady = name; steadyAt = now; return; }
  if (t && !(t.kind === 'face' && !person(t)) && now - steadyAt > 900 && !talking && (name !== saidKey || now - saidAt > 30000)) { saidKey = name; saidAt = now; say(`${_('这是')}${name}。`); }
}
const list = hero;
// What the 朗读 button says right now.
function sayNow() {
  if (talking) return hush();
  const t = mode === 'still' ? chosen : aim || guess;
  if ($('stage').classList.contains('waiting')) return say(_('正在准备，请稍等。'));
  if (hunt && !(t && !slipped())) return say($('heroName').textContent + '，' + $('heroAbout').textContent);
  if (t) return say((hunt ? _('找到了！') : '') + spoken(t));
  const names = [...new Set(shown().map(nameOf))].slice(0, 5);
  say(names.length ? `${_('我看到：')}${names.join('，')}。` : _('还没认出东西。请靠近一点，再对准。'));
}

/* ---------- camera, photo, freeze ---------- */

function clearView() { tracks = []; held = null; huntSpot = null; if (mode !== 'live' || !hunt) place = ''; fit = null; placeAt = 0; showPlace(); listKey = ''; list(); }
let awake = null;       // keeps the screen on while the camera is
async function stayAwake() { if (mode === 'live' && !document.hidden) try { awake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', stayAwake);
function stopCamera() { awake?.release().catch(() => {}); awake = null; stream?.getTracks().forEach(t => t.stop()); stream = null; video.srcObject = null; }

async function startCamera(auto) {
  const note = text => { $('startNote').textContent = _(text); if (mode !== 'start') toast(_(text)); };
  if (!navigator.mediaDevices?.getUserMedia) return note('这里打不开相机。请用 Safari 或 Chrome 打开这个网页。');
  $('btnCamera').disabled = true;
  try {
    const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    stopCamera(); stream = next;
    video.srcObject = stream; await video.play();
  } catch (e) {
    if (!auto) note(e.name === 'NotFoundError' ? '没有找到镜头。' : e.name === 'NotReadableError' ? '别的程序正在用镜头。请先关掉它，再点“开始”。' : '还没有允许使用镜头。请再点“开始”，然后选“允许”。');
    return;
  } finally { $('btnCamera').disabled = false; }
  const got = stream.getVideoTracks()[0], side = got.getSettings().facingMode;
  mirror = side ? side === 'user' : !/back|rear|environment/i.test(got.label);
  video.classList.toggle('mirror', mirror);
  got.onended = () => { if (stream) { toast(_('镜头断开了。请再点“开始”。')); close(); } };
  store.set('used', true);
  goLive();
}
async function goLive() {
  const s = ++session, loaded = load();
  putAway(); setMode('live'); measure(); clearView();
  try { await loaded; } catch { return; }
  if (!running(s)) return;
  listKey = ''; list();
  thingLoop(s); faceLoop(s);
  stayAwake();
}
function close() { session++; hush(); if (hunt) endHunt(); stopCamera(); putAway(); setMode('start'); clearView(); }
function back() { hush(); if (stream) goLive(); else close(); }

function toStill(source, sw, sh, [ax, ay, aw, ah] = WHOLE, canvas = still, most = 1920) {
  const w = sw * aw, h = sh * ah, k = Math.min(1, most / Math.max(w, h));
  canvas.width = Math.round(w * k); canvas.height = Math.round(h * k);
  const c = canvas.getContext('2d', { willReadFrequently: canvas !== still }); c.imageSmoothingQuality = 'high';
  c.drawImage(source, ax * sw, ay * sh, w, h, 0, 0, canvas.width, canvas.height);
}
let looking = false;

/* ---------- reading print ---------- */

const paper = document.createElement('canvas');
// How crisp a picture is: strong edges mean it was held still.
function crisp(c) {
  const w = Math.min(480, c.width), h = Math.round(w * c.height / c.width), t = document.createElement('canvas'); t.width = w; t.height = h;
  const p = t.getContext('2d', { willReadFrequently: true }), x0 = (c.width - w) / 2, y0 = Math.max(0, (c.height - h) / 2);
  p.drawImage(c, x0, y0, w, h, 0, 0, w, h);
  const d = p.getImageData(0, 0, w, h).data; let s = 0;
  for (let i = 4; i < d.length; i += 4) { const e = d[i + 1] - d[i - 3]; s += e * e; }
  return s;
}
function toPage() { session++; if (hunt) endHunt(); putAway(); setMode('page'); $('lines').replaceChildren(); $('pageNote').textContent = ''; $('pageTitle').textContent = _('正在看字…'); }
async function readScene() {
  if (mode !== 'still' && !video.videoWidth) return;
  if (!smartOn) { const text = _('识字功能还在下载，请稍等。'); toast(text); return say(text); }
  if (mode === 'still') { say(_('正在看字，请稍等。')); toStill(still, still.width, still.height, WHOLE, paper, 2600); toPage(); return readPaper(); }
  const area = visible();
  say(_('正在看字，请拿稳。'));
  // The sharpest of a few moments, since hands shake.
  let best = -1; const one = document.createElement('canvas');
  for (let i = 0; i < 4 && mode === 'live'; i++) {
    toStill(video, video.videoWidth, video.videoHeight, area, one, 2600);
    const c = crisp(one);
    if (c > best) { best = c; toStill(one, one.width, one.height, WHOLE, paper, 2600); }
    await nap(120);
  }
  toPage(); readPaper();
}
async function readPaper() {
  const s = session;
  try {
    await load(); await smart;
    const bitmap = await createImageBitmap(paper), found = await ask('read', { bitmap }, [bitmap]);
    if (s !== session) return;
    if (!found?.length) { $('pageTitle').textContent = _('没看清字'); $('pageNote').textContent = _('请靠近一点、拿稳，光线亮一些，再试一次。也可以点“拍清楚点”。'); return say(_('没看清字。请靠近一点，再试一次。')); }
    $('pageTitle').textContent = _('读到的文字');
    $('lines').replaceChildren(...found.map(({ text, sure }) => {
      const li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button'; b.textContent = text; b.dataset.say = text;
      if (sure < 0.82) { const m = document.createElement('small'); m.textContent = ' ' + _('（看不太清）'); b.append(m); }
      b.onclick = () => { if (!String(getSelection())) readFrom([b]); };
      li.append(b); return li;
    }));
    $('pageNote').textContent = _('点一行，就读那一行。药名、药量和金额很要紧，请再请家人或药师核对一遍。');
    $('pageBody').scrollTop = 0;
    readFrom([...$('lines').querySelectorAll('button')]);
  } catch (e) { console.warn(e); if (s === session) { $('pageTitle').textContent = _('没读成，请再试一次'); hush(); } }
}
function readFrom(rows) {
  say(rows.map(b => b.dataset.say), i => { rows.forEach((b, j) => b.classList.toggle('now', j === i)); if (i !== null) rows[i].scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' }); });
}
async function openPicture(file) { try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { toast(_('这张照片打不开，请换一张。')); return null; } }
async function readPhoto(file) {
  const img = file && await openPicture(file);
  if (!img) return;
  hush(); toStill(img, img.width, img.height, WHOLE, paper, 2600); img.close();
  toPage(); readPaper();
}
async function openPhoto(file) {
  const img = file && await openPicture(file);
  if (!img) return;
  hush(); if (hunt) endHunt(); session++; putAway(); setMode('still'); clearView(); measure();
  toStill(img, img.width, img.height); img.close();
  return lookAtStill();
}

/* ---------- one thing up close: tap anything ---------- */

let chosen = null;
function putAway() { chosen = null; $('maybe').replaceChildren(); $('btnTeach').hidden = true; }
async function shoot() {
  if (mode !== 'live' || !video.videoWidth) return;
  const area = visible(), [ax, ay, aw, ah] = area;
  toStill(video, video.videoWidth, video.videoHeight, area);
  if (hunt) endHunt();
  tracks = tracks.filter(t => !isSpot(t));
  for (const t of tracks) for (const b of [t.box, t.at]) { b[0] = (b[0] - ax) / aw; b[1] = (b[1] - ay) / ah; b[2] /= aw; b[3] /= ah; }
  session++; hush(); setMode('still'); list();
}
// Where a tap landed, from 0 to 1 across the picture.
function pointOf(e) {
  const g = geometry(), r = $('view').getBoundingClientRect(); let x = (e.clientX - r.left - g.x) / g.w; const y = (e.clientY - r.top - g.y) / g.h;
  if (g.flip) x = 1 - x;
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}
async function tapped(e) {
  if (!ready || looking || $('stage').classList.contains('waiting')) return;
  const p = pointOf(e), g = geometry();
  if (!p) return;
  const mx = 22 / g.w, my = 22 / g.h;       // a fingertip's margin, for small things
  const hit = shown().filter(t => p.x > t.box[0] - mx && p.x < t.box[0] + t.box[2] + mx && p.y > t.box[1] - my && p.y < t.box[1] + t.box[3] + my).sort((a, b) => a.box[2] * a.box[3] - b.box[2] * b.box[3])[0];
  if (hit?.kind === 'face') return openFace(hit);
  if (hit && !isPerson(hit) && !isSpot(hit)) return inspect(hit);
  if (!smartOn) return toast(_('还在下载，请稍等一会儿再点。'));
  if (mode === 'live') { const a = visible(); await shoot(); p.x = (p.x - a[0]) / a[2]; p.y = (p.y - a[1]) / a[3]; }
  // Nothing labelled there: try three sizes around the point and keep the clearest answer.
  const s = session, W = still.width, H = still.height, looks = [0.2, 0.36, 0.6].map((k, id) => {
    const side = Math.min(W, H) * k, w = side / W, h = side / H;
    return { id, any: true, plant: plantsOn, read: id === 1, box: [Math.min(Math.max(p.x - w / 2, 0), 1 - w), Math.min(Math.max(p.y - h / 2, 0), 1 - h), w, h] };
  });
  chosen = null; looking = true; list();
  try {
    const seen = await lookAt(still, looks);
    if (s !== session) return;
    // The tightest look that gives a clear answer wins: a wide one tends to name the wall behind.
    const best = seen.find(v => v.clear) || [...seen].sort((a, b) => b.sure - a.sure)[0], sure = best.clear;
    const t = newTrack('thing', { name: 'Something', box: looks[best.id].box, score: 1 }, 9);
    Object.assign(t, { print: best.print, plant: null, maybe: sure ? best.maybe : [best.exact, ...best.maybe], exact: sure ? best.exact : null, brand: seen.map(v => v.brand).find(Boolean) || null, words: seen[1].words, readAt: 1, looks: 1, unsure: !sure, byTap: true });
    if (t.brand && !sure) t.unsure = false;
    const leaf = seen.filter(v => v.plant).sort((a, b) => b.plant.sure - a.plant.sure)[0];
    learn([{ ...best, id: t.id, plant: leaf?.plant }], true); looking = false;
    if (t.plant?.level || (t.plant && plantGuesses(t).length)) t.unsure = false;
    tracks.push(t); return inspect(t);
  } catch (e) { console.warn(e); toast(_('没认出来，请再点一次。')); }
  finally { looking = false; list(); }
}
for (const el of [video, still]) el.addEventListener('click', tapped);

// Flowers, trees, houseplants, crops and weeds: the plant expert studies what is in the middle.
let warnedPlants = false;
async function nameFlower() {
  if (looking || $('stage').classList.contains('waiting') || (mode !== 'still' && !video.videoWidth)) return;
  if (!plantsOn) { const text = _('认花草的功能还在下载，请稍等。'); toast(text); return say(text); }
  const near = mode === 'still' ? chosen : aim, leafy = near?.kind === 'thing' && GREEN.has(near.better ?? near.name) ? near : null;
  if (mode === 'live') await shoot();
  const s = session, box = leafy ? leafy.box : [0, 0, 1, 1];
  chosen = null; looking = true; list(); say(_('正在看花草，请稍等。'));
  try {
    const [v] = await lookAt(still, [{ id: 0, any: true, plant: 'asked', leaf: leafy?.leaf, box }]);
    if (s !== session) return;
    const t = newTrack('thing', { name: 'Something', box, score: 1 }, 9);
    Object.assign(t, { readAt: 1, looks: 1, byTap: true });
    learn([{ ...v, id: t.id, name: 'Something', exact: null, maybe: [], brand: null }], true); tracks = leafy ? [...tracks.filter(o => o !== leafy), t] : [t];
    t.print = v.print; t.plant = v.plant; t.exact = null; t.maybe = []; t.notPlant = !v.green; t.unsure = !v.green || (!v.plant.level && !plantGuesses(t).length);
    looking = false; chosen = t; card();
    const careful = !t.unsure && !warnedPlants;
    warnedPlants ||= careful;
    say([spoken(t), careful && _('请不要只凭这个结果，去吃野菜、野果或草药。')]);
  } catch (e) { console.warn(e); toast(_('没认出来，请再点一次。')); }
  finally { if (s === session) looking = false; list(); }
}
async function inspect(t) {
  if (mode === 'live') await shoot();       // the boxes move along with the picture, so t still points at its thing
  if (mode !== 'still') return;
  chosen = t; card(); 
  if (!(t.byTap || typeof t.name !== 'number' || (t.readAt === 1))) {
    const s = session;
    t.readAt = 1; t.pending = true; list();
    if (smartOn) { const seen = await lookAt(still, [asLook(t, canRead(t))]).catch(() => []); if (s !== session) return; learn(seen, true); }
    t.pending = false;
    if (chosen !== t) return;
    card();
  }
  say(spoken(t));
}
// Other names it could be, as buttons, and the button to teach it a name.
function card() {
  const t = chosen;
  $('btnTeach').hidden = !t; list();
  if (!t || t.mine) return;
  if (t.plant && !t.notPlant) {
    const names = plantGuesses(t).slice(0, 3);
    return $('maybe').replaceChildren(...(t.pending ? [] : names.map(n => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = n + '？';
      b.onclick = () => { t.plant = { ...t.plant, ...t.plant.maybe.find(m => ofPair(m.name) === n), level: 'kind', maybe: t.plant.maybe.map(m => ({ ...m, share: ofPair(m.name) === n ? 1 : 0.05 })) }; card(); say(spoken(t)); };
      return b;
    })));
  }
  const now = nameOf(t), others = [...new Set(t.maybe.map(zhName))].filter(n => n && !now.includes(n)).slice(0, 3);
  $('maybe').replaceChildren(...(t.pending ? [] : others.map(n => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = n + '？';
    b.onclick = () => { t.exact = t.maybe.find(m => zhName(m) === n); t.unsure = false; card(); say(spoken(t)); };
    return b;
  })));
  if (t.unsure && plantsOn && !t.notPlant && !t.pending) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = _('是花草吗？'); b.onclick = nameFlower; $('maybe').append(b);
  }
}
// A photo from the library gets one careful pass over everything in it.
async function lookAtStill() {
  const s = session;
  looking = true; list();
  try {
    await load();
    let all = [];
    for (const parts of [[WHOLE], closeUps(WHOLE)]) {
      const { found } = await findThings(still, parts, [], true);
      if (s !== session) return;
      all = [...all, ...found.flatMap(({ part, found }) => found.map(f => ({ ...f, zoom: part[2] < 1 })))];
      tracks = []; update('thing', tidy(all), true);
    }
    findFacesLater(s);
    const size = t => Math.sqrt(t.box[2] * t.box[3]) * t.score;
    const main = tracks.filter(t => t.kind === 'thing' && t.name !== PERSON).sort((a, b) => size(b) - size(a));
    if (main[0]) { await smart; if (s !== session) return; learn(await lookAt(still, main.slice(0, 8).map(t => asLook(t, false))), true); if (s !== session) return; looking = false; return inspect(main[0]); }
    await smart; if (s !== session) return;
    const box = [0.05, 0.05, 0.9, 0.9], [v] = await lookAt(still, [{ id: 0, any: true, plant: plantsOn, read: true, box }]);
    if (s !== session) return;
    looking = false;
    const t = Object.assign(newTrack('thing', { name: 'Something', box, score: 1 }, 9), { print: v.print, plant: v.plant || null, exact: v.clear ? v.exact : null, maybe: v.clear ? v.maybe : [v.exact, ...v.maybe], brand: v.brand, words: v.words, looks: 1, unsure: !v.clear && !v.brand && !v.plant, byTap: true });
    tracks.push(t); inspect(t);
  } catch (e) { console.warn(e); toast(_('这张照片没认出来，请换一张。')); }
  finally { if (s === session) { looking = false; list(); } }
}
const findFacesLater = s => facesUp.then(() => findFaces(still, true)).then(found => { if (s === session) { update('face', found, true); list(); } }).catch(console.warn);

/* ---------- people and names ---------- */

function thumbOf(t) {
  const src = mode === 'still' ? still : frame(960), [x, y, w, h] = t.box;
  const side = Math.min(Math.max(w * src.width, h * src.height) * 1.3, src.width, src.height), c = document.createElement('canvas');
  const left = Math.min(Math.max((x + w / 2) * src.width - side / 2, 0), src.width - side), top = Math.min(Math.max((y + h / 2) * src.height - side / 2, 0), src.height - side);
  c.width = c.height = 160;
  c.getContext('2d').drawImage(src, left, top, side, side, 0, 0, 160, 160);
  return c.toDataURL('image/jpeg', 0.8);
}
function openFace(t) {
  if (person(t)) say(spoken(t));
  if (!t.faces.length) return toast(_('请先别动，再点一次。'));
  naming = { track: t, thumb: thumbOf(t), faces: [...t.faces] };
  openNameBox(person(t)?.name || '', '这是谁？');
}
$('nameBox').onclose = () => { naming = null; };
$('btnTeach').onclick = async () => {
  const t = chosen, b = $('btnTeach');
  if (!t) return;
  if (!smartOn) return toast(_('还在下载，请稍等一会儿再点。'));
  hush(); b.disabled = true;
  try {
    // Three framings, so it is recognised from a little nearer or farther too.
    const [x, y, w, h] = t.box, grow = k => { const W = Math.min(1, w * k), H = Math.min(1, h * k); return [Math.min(Math.max(x + (w - W) / 2, 0), 1 - W), Math.min(Math.max(y + (h - H) / 2, 0), 1 - H), W, H]; };
    const seen = await lookAt(still, [1, 0.8, 1.3].map((k, id) => ({ id, any: true, box: grow(k) })));
    naming = { track: t, thumb: thumbOf(t), prints: seen.map(v => pack(v.print)) };
    openNameBox(given(t) || '', '给它起个名字');
  } catch (err) { console.warn(err); toast(_('没记住，请再试一次。')); }
  finally { b.disabled = false; }
};
function openNameBox(value, heading) {
  $('nameThumb').src = naming.thumb; $('nameTitle').textContent = _(heading);
  $('nameNote').textContent = _(naming.prints ? '比如“我的药盒”。名字只存在这台设备上。' : '请先问过对方。照片和名字只存在这台设备上。');
  $('nameInput').value = value;
  $('nameBox').showModal(); $('nameInput').focus();
}
$('nameForm').onsubmit = e => {
  e.preventDefault();
  const name = $('nameInput').value.trim();
  if (!name) return $('nameInput').focus();
  const { track, thumb, faces, prints } = naming;
  let ok;
  if (prints) {
    const old = things.find(t => t.id === track.mine) || things.find(t => t.name === name);
    if (old) { old.name = name; old.thumb = thumb; old.prints = [...old.prints, ...prints].slice(-12); track.mine = old.id; }
    else { const t = { id: 't' + Date.now().toString(36), name, thumb, prints }; things.push(t); track.mine = t.id; }
    track.votes = [track.mine]; track.alike = 1; track.unsure = false;
    for (const t of tracks) if (t !== track && t.mine === track.mine) { t.mine = null; t.votes = []; }
    ok = store.set('things', things);
  } else {
    const current = person(track), same = people.find(p => p.name === name);
    const looks = [...new Set([...faces, ...track.faces])].slice(-5).map(f => Array.from(f, v => +v.toFixed(4)));
    if (current && !same) current.name = name;
    else if (same) { same.faces = [...same.faces, ...looks].slice(-15); same.thumb = thumb; }
    else people.push({ id: 'p' + Date.now().toString(36), name, thumb, faces: looks });
    ok = store.set('people', people); recheck();
  }
  $('nameBox').close(); card();
  const text = ok ? `${_('记住了：')}${name}` : _('这个浏览器不让保存，关掉后就会忘记。');
  toast(text); say(text);
};
function row(p, forget) {
  const li = document.createElement('li'), img = new Image(), s = document.createElement('span'), b = document.createElement('button'), seen = sightings[p.id];
  img.src = p.thumb; img.alt = ''; s.textContent = p.name; b.type = 'button'; b.textContent = _('忘掉');
  b.onclick = () => { if (!b.sure) { b.sure = true; b.textContent = _('再点一次'); return; } forget(p); recheck(); showPeople(); };
  li.append(img, s, b);
  if (seen) {
    const when = document.createElement('small'), look = document.createElement('details'), top = document.createElement('summary'), pic = new Image();
    when.textContent = _('上次看到：') + lastSeen(p.id); s.append(when);
    top.textContent = _('看看在哪里'); pic.src = seen.pic; pic.alt = ''; look.append(top, pic); li.append(look);
  }
  return li;
}
function forgetThing(p) { delete sightings[p.id]; store.set('seen', sightings); things = things.filter(q => q !== p); store.set('things', things); for (const t of tracks) if (t.mine === p.id) { t.mine = null; t.votes = []; } }
function showPeople() {
  $('people').replaceChildren(...people.map(p => row(p, () => { people = people.filter(q => q !== p); store.set('people', people); })), ...things.map(p => row(p, forgetThing)));
  if (!people.length && !things.length) { const li = document.createElement('li'); li.className = 'none'; li.textContent = _('还没有存过。'); $('people').append(li); }
}

/* ---------- buttons ---------- */

for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
for (const p of document.querySelectorAll('.pick')) for (const b of p.children) b.onclick = () => { choice[p.dataset.set] = b.dataset.v; store.set(p.dataset.set, b.dataset.v); dress(); if (p.dataset.set === 'voice' || p.dataset.set === 'rate') tryVoice(); if (p.dataset.set === 'size') requestAnimationFrame(measure); };
const tryVoice = () => say(_('您好，我会这样读给您听。'));
$('btnCamera').onclick = () => { say(_('请对准一样东西。')); startCamera(); };       // speaking on a tap also allows speaking later on
$('btnTalk').onclick = sayNow;
$('btnRead').onclick = readScene;
$('btnPlant').onclick = nameFlower;
$('btnBack').onclick = $('pageBack').onclick = back;
$('pageTalk').onclick = () => { const rows = [...$('lines').querySelectorAll('button')]; if (talking) hush(); else if (rows.length) readFrom(rows); else say($('pageTitle').textContent + '。' + $('pageNote').textContent); };
$('pageSnap').onclick = () => { hush(); $('snap').click(); };
$('snap').onchange = e => { readPhoto(e.target.files[0]); e.target.value = ''; };
$('btnPick').onclick = () => { $('settingsBox').close(); $('file').click(); };
$('file').onchange = e => { openPhoto(e.target.files[0]); e.target.value = ''; };
$('hero').onclick = () => { const t = aim || guess; if (!t || isSpot(t)) return; if (t === guess) { const r = $('view').getBoundingClientRect(); return tapped({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }); } if (t.kind === 'face') openFace(t); else if (!isPerson(t)) inspect(t); };
$('btnFind').onclick = () => { hush(); $('findInput').value = ''; showWants(); $('findBox').showModal(); };
function showWants() {
  const q = $('findInput').value, found = matches(q);
  $('findList').replaceChildren(...found.map(w => {
    const li = document.createElement('li'), b = document.createElement('button');
    b.type = 'button'; b.textContent = w.name; b.className = w.own ? 'own' : ''; b.onclick = () => startHunt(w); li.append(b); return li;
  }));
  $('findNote').textContent = found.length ? '' : _('这个我不认识。换个简单的说法，或者先给它起个名字。');
}
$('findInput').oninput = showWants;
$('findForm').onsubmit = e => { e.preventDefault(); const w = matches($('findInput').value)[0]; if (w && $('findInput').value.trim()) startHunt(w); };
$('huntStop').onclick = () => { hush(); endHunt(); };
$('btnSettings').onclick = () => { hush(); $('settingsBox').showModal(); };
$('btnTry').onclick = tryVoice;
$('btnPeople').onclick = () => { $('settingsBox').close(); showPeople(); $('peopleBox').showModal(); };
$('btnExit').onclick = () => { $('settingsBox').close(); close(); };
$('btnFlip').onclick = () => { $('settingsBox').close(); facing = mirror ? 'environment' : 'user'; startCamera(); };
$('auto').checked = auto;
$('auto').onchange = e => { auto = e.target.checked; store.set('auto', auto); };
$('remember').checked = keepSightings();
$('remember').onchange = e => { store.set('remember', e.target.checked); if (!e.target.checked) { sightings = {}; store.set('seen', sightings); } };
new ResizeObserver(measure).observe($('view'));

/* ---------- installing ---------- */

const agent = navigator.userAgent, apple = /iPhone|iPad/.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const SHARE = '<svg viewBox="0 0 24 24" role="img"><path d="M12 15V3.500M8 7l4-3.500L16 7M7.500 10.500H5.500v10h13v-10h-2"/></svg>', PLUS = '<svg viewBox="0 0 24 24" role="img"><rect x="4" y="4" width="16" height="16" rx="3.500"/><path d="M12 8.500v7M8.500 12h7"/></svg>';
let offer = null;
function installHelp() {
  const chat = /MicroMessenger|WeChat|Line\/|FBAN|FBAV|Instagram/i.test(agent), other = apple && /CriOS|FxiOS|EdgiOS/.test(agent);
  const [title, steps] = installed ? [] : chat ? ['请先用浏览器打开', ['点右上角的“···”', '选“在浏览器中打开”或“在 Safari 中打开”']]
    : apple ? ['先放到桌面，以后一点就开', [other ? '点地址栏旁边的分享按钮|' + SHARE : '点屏幕上的分享按钮|' + SHARE, '往下找，点“添加到主屏幕”|' + PLUS, '点“添加”，再从桌面打开“大字相机”']] : offer ? ['先放到桌面，以后一点就开', []] : [];
  $('install').hidden = !title; $('btnInstall').hidden = !offer;
  if (!title) return;
  $('installTitle').textContent = _(title);
  $('installSteps').replaceChildren(...steps.map(s => { const [text, icon] = s.split('|'), li = document.createElement('li'), p = document.createElement('span'); p.textContent = _(text); if (icon) p.insertAdjacentHTML('beforeend', icon); li.append(p); return li; }));
}
addEventListener('beforeinstallprompt', e => { e.preventDefault(); offer = e; installHelp(); });
addEventListener('appinstalled', () => { offer = null; installHelp(); });
$('btnInstall').onclick = () => offer?.prompt();

// The service worker one folder up keeps both apps working offline, and locks the page down so it may use every processor core.
// That needs one quick reload on the very first visit, before the camera is started.
const fresh = () => { if (mode === 'start' && !self.crossOriginIsolated && !sessionStorage.getItem('dazi.fresh')) { sessionStorage.setItem('dazi.fresh', 1); location.reload(); } };
if (navigator.serviceWorker) {
  const had = !!navigator.serviceWorker.controller, began = Date.now();
  if (had) fresh();
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!had) fresh(); else if (mode === 'start' || Date.now() - began < 6000) location.reload(); else toast(_('有新版本了。关掉再打开，就能用上。'), 9000);
  }, { once: true });
  navigator.serviceWorker.register('../sw.js').then(r => document.addEventListener('visibilitychange', () => { if (!document.hidden) r.update().catch(() => {}); })).catch(() => {});
}

setMode('start'); dress(); draw();
// Open straight into the camera when it was allowed before.
(async () => {
  let allowed = false;
  if (store.get('used', false)) try { allowed = (await navigator.permissions.query({ name: 'camera' })).state === 'granted'; } catch {}
  if (mode === 'start' && allowed) startCamera(true);
})();
