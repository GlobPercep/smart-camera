// The seeing part, off the main thread so the camera stays smooth.
//  find  names and places objects (D-FINE, 365 everyday things), with zoomed-in second looks for small ones
//  look  studies one object: its exact name and brand logo (SigLIP 2), the words printed on it (PP-OCRv5),
//        and a fingerprint to know it by
//  where says what kind of place this is; seek hunts for one thing the person asked for
// The Chinese app (zh/) uses this same file: it sends its own word lists with 'init', and gets a reader for Chinese print.
// The finder loads first so the camera is usable quickly; the rest follows in the background.
import { FINE_NAMES, FINER, THING_NAMES, NO_BRAND, TITLED, PERSON } from './names.js';
import { BRANDS, brandIn, wordsOn } from './brands.js';
import { PLACES } from './places.js';
import { TYPES } from './types.js';

// Locked down before any engine loads: this code can read the app's own files and nothing else,
// so pictures have no way out of the device from here.
const ownFetch = self.fetch.bind(self), OwnWorker = self.Worker;
self.fetch = (what, options) => {
  const url = new URL(what?.url || what, location.href);
  return url.origin === location.origin ? ownFetch(what, options) : Promise.reject(new Error('Blocked: ' + url.origin));
};
const lock = (name, value) => Object.defineProperty(self, name, { value, writable: false, configurable: false });
for (const name of ['XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport', 'BroadcastChannel', 'RTCPeerConnection', 'SharedWorker']) lock(name, undefined);
const at = path => new URL('./' + path, import.meta.url).href;
// The engine may start copies of itself to use more processor cores. Nothing else may be started.
const HELPERS = [at('lib/ort-gpu-loader.js'), at('lib/ort-cpu-loader.js')];
lock('Worker', function (url, options) {
  if (!HELPERS.includes(String(url))) throw new Error('Blocked: ' + url);
  return new OwnWorker(url, options);
});

// Every model and engine file must match its published SHA-256, or it is not used.
// [number of parts the file is stored in (0 means one plain file), checksum of the whole]
const SUMS = {
  'models/things-gpu': [2, 'bf2a37eb8c642a87af538a8459bb072b2df4a0b75f087df21f780c1e65cb7757'],
  'models/things-cpu': [1, 'df8841c05afffc6a4e57732fb43929eb4ba8f228ab812b14d6c8b76517749c1b'],
  'models/look': [3, '2811fb7243e1036bec127236089ebde43942d446874e6a36715e4c9b268ffec4'],
  'models/text-find': [1, 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d'],
  'models/text-read': [1, '7888113072263cb471b93f66dd5e2ad70548dc526fa1ace760d0d973dd121498'],
  'lib/ort-gpu.wasm': [0, 'ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec'],
  'lib/ort-cpu.wasm': [0, '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d'],
  'models/words.bin': [0, '0563183fda741b6c8c2f55b4da5334c8abfb547154587d23f3b3d19e7ee1b412'],
  'models/types.bin': [0, '86dba0397e199fb404e0774ca75ba4b6bfaa6afbb1e9fdfd8014fb05efa996b4'],
  'models/places.bin': [0, '700d220b0104d91adcddc1017c1ce7d10dfcb3c9d761885f3bdc35d88504155b'],
  // Only for the Chinese app.
  'models/text-read-zh': [1, '6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884'],
  'models/letters-zh.json': [0, 'b50d01361bea9087ccb896a6381c1a8334e2af14ae0f1036571bd06cdc3832bf'],
  'models/home-zh.bin': [0, 'aeebdb1a5638eae031b07cb0410a26284ac34a37f06b6e16a5881c51338e6877'],
  'models/plants': [3, '413de7e9191f5f34688a3b72359fc107e67c4e3ab54ab5811fbe42a85d3a7a9c'],
  'models/plants.bin': [0, '90c4c942db9697fda5fcbfb0af8f1d2932772461b77e270a6ac747abdc71ff4b'],
  'models/plants.json': [0, '9444b4d1f05453cf79baf17c7274f9c4132f1c6a258b09819ca80e952db3d71f'],
  'models/plants-check.bin': [0, '4aa647f4dcc90ea83bb4d950a1a680395b7810802599ff4881205a7ede940c3d'],
};
const CLASSES = 366, SIZE = 768;
// Set by the Chinese app only: { brands: [[print, name]], home: [[name, [kinds it can be]]] }.
let zh = null;
let cores = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
let flora = null, floraFiles = null;       // the plant expert, Chinese app only
let ort, detector, looker, finder, reader, words, places, letters, onGpu = false;

async function load(path, onBytes = () => {}) {
  const [parts, right] = SUMS[path], chunks = [];
  let size = 0;
  for (let i = 1; i <= Math.max(1, parts); i++) {
    const res = await fetch(at(parts ? `${path}.${i}.bin` : path));
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    for (const r = res.body.getReader(); ;) {
      const { done, value } = await r.read();
      if (done) break;
      chunks.push(value); size += value.length; onBytes(value.length);
    }
  }
  const all = new Uint8Array(size);
  let i = 0;
  for (const c of chunks) { all.set(c, i); i += c.length; }
  const sum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', all)), b => b.toString(16).padStart(2, '0')).join('');
  if (sum !== right) throw new Error(`${path} is not the file it should be`);
  return all;
}

/* ---------- starting up ---------- */

async function gpuReady() {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    return !!adapter && adapter.features.has('shader-f16') && !adapter.info?.isFallbackAdapter;
  } catch { return false; }
}
const open = (bytes, gpu) => ort.InferenceSession.create(bytes, { executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'], logSeverityLevel: 3 });
async function start(gpu, tell) {
  const [engine, wasm, things] = await Promise.all([
    import(gpu ? './lib/ort-gpu.js' : './lib/ort-cpu.js'),
    load(gpu ? 'lib/ort-gpu.wasm' : 'lib/ort-cpu.wasm', tell), load(gpu ? 'models/things-gpu' : 'models/things-cpu', tell),
  ]);
  ort = engine;
  ort.env.wasm.wasmBinary = wasm;
  ort.env.wasm.wasmPaths = { mjs: at(gpu ? 'lib/ort-gpu-loader.js' : 'lib/ort-cpu-loader.js') };
  ort.env.wasm.numThreads = cores;
  ort.env.wasm.initTimeout = 20000;
  detector = await open(things, gpu);
  onGpu = gpu;
}
// A known drawing with known answers: catches graphics drivers that run but give wrong results.
const CHECKS = [[7, 0.44, [0.69, 0.195, 0.158, 0.583]], [11, 0.45, [0.859, 0.615, 0.073, 0.051]]];
const checkPicture = async () => createImageBitmap(await (await fetch(at('models/check.png'))).blob());
async function gpuIsRight() {
  const picture = await checkPicture();
  await detect(picture);
  const t = performance.now(), found = await detect(picture), took = performance.now() - t;
  const near = (f, box) => f.box.every((v, i) => Math.abs(v - box[i]) < 0.04);
  return took < 1200 && CHECKS.every(([name, score, box]) => found.some(f => f.name === name && Math.abs(f.score - score) < 0.12 && near(f, box)));
}
async function init({ noGpu, oneCore, chinese }) {
  if (chinese) { zh = chinese; addTypes(zh.home.map(([name]) => ({ name, strict: true })), zh.home.map(h => h[1])); }
  if (oneCore) cores = 1;
  const tell = n => postMessage({ type: 'bytes', n });
  if (!noGpu && await gpuReady()) {
    postMessage({ type: 'size', n: 68.7e6 });
    try { await start(true, tell); if (await gpuIsRight()) return { gpu: true }; } catch (e) { console.warn('Graphics path not used:', e); }
    // The two engines share global state, so the processor path needs a fresh worker.
    return { retry: true };
  }
  await start(false, tell);
  return { gpu: false };
}
// The second helping: exact names, brands and reading. Fetched while the camera is already in use.
let extras = null;
async function fetchMore() {
  const tell = n => postMessage({ type: 'more', n });
  const [look, list, kinds, spots, find, read, chars, home] = await Promise.all([
    load('models/look', tell), load('models/words.bin', tell), load('models/types.bin', tell), load('models/places.bin', tell), load('models/text-find', tell), load(zh ? 'models/text-read-zh' : 'models/text-read', tell),
    zh ? load('models/letters-zh.json', tell).then(b => JSON.parse(new TextDecoder().decode(b))) : fetch(at('models/letters.json')).then(r => r.json()), zh && load('models/home-zh.bin', tell),
  ]);
  extras = { look, list, kinds, spots, find, read, chars, home };
}
// The fingerprint of the lamp in the drawing must come out as the known one.
async function looksRight() {
  const known = unit(Float32Array.from(new Int8Array(await (await fetch(at('models/check.bin'))).arrayBuffer()))), got = await fingerprint(await checkPicture(), CHECKS[0][2]);
  return got.reduce((a, v, i) => a + v * known[i], 0) > 0.93;
}
// Each name is stored as 768 small numbers; bring them all to length 1.
function rows(bytes) {
  const raw = new Int8Array(bytes.buffer), out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += SIZE) {
    let sum = 0;
    for (let j = i; j < i + SIZE; j++) sum += raw[j] * raw[j];
    const k = 1 / (Math.sqrt(sum) || 1);
    for (let j = i; j < i + SIZE; j++) out[j] = raw[j] * k;
  }
  return out;
}
async function openMore() {
  const { look, list, kinds, spots, find, read, chars, home } = extras;
  extras = null;
  letters = chars;
  // One long list: everyday names, finer names, brand logos, brand products, exact types.
  const parts = [list, kinds, ...(home ? [home] : [])].map(rows);
  words = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((n, p) => { words.set(p, n); return n + p.length; }, 0);
  places = rows(spots);
  if (onGpu) {
    // The same kind of check as the finder gets; if it fails, this one model runs on the processor.
    let right = false;
    try { looker = await open(look, true); right = await looksRight(); } catch (e) { console.warn('Exact names will use the processor:', e); }
    if (!right) looker = null;
  }
  looker ??= await open(look, false);
  finder = await open(find, false);
  reader = await open(read, false);
}

// A third helping for the Chinese app: the plant expert.
async function fetchPlants() {
  const tell = n => postMessage({ type: 'plants', n });
  const [look, prints, names, check] = await Promise.all(['models/plants', 'models/plants.bin', 'models/plants.json', 'models/plants-check.bin'].map(f => load(f, tell)));
  floraFiles = { look, prints, names: JSON.parse(new TextDecoder().decode(names)), check };
}
async function openPlants() {
  const files = floraFiles, { plantExpert } = await import('./plants.js');
  floraFiles = null;
  flora = await plantExpert(files, { open, numbers, put, square, picture: checkPicture }, onGpu);
}
// What plant is in this part of the picture? earlier: what former looks at the same plant added up to.
async function plantIn(source, box, earlier, quick) {
  let leaf = await flora.print(source, box, quick);
  if (earlier) leaf = flora.unit(leaf.map((v, i) => v + earlier.print[i] * earlier.n));
  return { leaf, ...flora.name(leaf) };
}

/* ---------- finding ---------- */

const pad = new OffscreenCanvas(1, 1), ink = pad.getContext('2d', { willReadFrequently: true });
// What is on the scratch canvas, as numbers. order: which colour goes first.
function numbers(w, h, mean, std, order = [0, 1, 2], full = w) {
  const d = ink.getImageData(0, 0, w, h).data, n = full * h, out = new Float32Array(3 * n);
  for (let k = 0; k < 3; k++) {
    const c = order[k], m = mean[k], s = 1 / (255 * std[k]), b = m / std[k];
    for (let y = 0; y < h; y++) for (let x = 0, i = (y * w) * 4 + c, j = k * n + y * full; x < w; x++, i += 4, j++) out[j] = d[i] * s - b;
  }
  return new ort.Tensor('float32', out, [1, 3, h, full]);
}
function sheet(w, h) { if (pad.width !== w || pad.height !== h) { pad.width = w; pad.height = h; } ink.setTransform(1, 0, 0, 1, 0, 0); ink.imageSmoothingQuality = 'high'; }
function put(source, [x, y, w, h], tw, th = tw) { sheet(tw, th); ink.drawImage(source, x * source.width, y * source.height, w * source.width, h * source.height, 0, 0, tw, th); }

async function detect(source, part = [0, 0, 1, 1], size = 640, area = [0, 0, 1, 1]) {
  put(source, part, size);
  const res = await detector.run({ pixel_values: numbers(size, size, [0, 0, 0], [1, 1, 1]) });
  const l = res.logits.data, b = res.pred_boxes.data, [rx, ry, rw, rh] = part, [ax, ay, aw, ah] = area, out = [], e = 0.012;
  for (let q = 0; q < l.length / CLASSES; q++) {
    let top = -99, name = 0;
    for (let k = 1; k < CLASSES; k++) if (l[q * CLASSES + k] > top) { top = l[q * CLASSES + k]; name = k; }
    const score = 1 / (1 + Math.exp(-top));
    if (!(score > 0.2)) continue;
    const bw = b[q * 4 + 2], bh = b[q * 4 + 3], x = Math.max(0, b[q * 4] - bw / 2), y = Math.max(0, b[q * 4 + 1] - bh / 2), r = Math.min(1, x + bw), u = Math.min(1, y + bh);
    // In a close-up, skip things cut by its inner edges: the full view of the area has them whole.
    if ((rx > ax + 0.001 && x < e) || (ry > ay + 0.001 && y < e) || (rx + rw < ax + aw - 0.001 && r > 1 - e) || (ry + rh < ay + ah - 0.001 && u > 1 - e)) continue;
    // The runners-up, so a closer look can overrule a near miss.
    const near = [];
    for (let k = 2; k < CLASSES; k++) if (l[q * CLASSES + k] > top - 4) near.push([k, l[q * CLASSES + k]]);
    out.push({ name, score, near, box: [rx + x * rw, ry + y * rh, (r - x) * rw, (u - y) * rh] });
  }
  return out;
}

/* ---------- looking closely ---------- */

// A slightly loose square around the object, which shows it whole and undistorted.
function square(source, [x, y, w, h], k = 1.12) {
  const W = source.width, H = source.height, side = Math.min(Math.max(w * W, h * H) * k, Math.min(W, H));
  const cx = Math.min(Math.max((x + w / 2) * W, side / 2), W - side / 2), cy = Math.min(Math.max((y + h / 2) * H, side / 2), H - side / 2);
  return [(cx - side / 2) / W, (cy - side / 2) / H, side / W, side / H];
}
const fingerprint = (source, box, k) => printOf(source, square(source, box, k));
async function printOf(source, part) {
  put(source, part, 256);
  const res = await looker.run({ [looker.inputNames[0]]: numbers(256, 256, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]) }, ['pooler_output']);
  return unit(Float32Array.from(res.pooler_output.data));
}
function unit(v) { let s = 0; for (const x of v) s += x * x; s = 1 / (Math.sqrt(s) || 1); return v.map(x => x * s); }
function like(print, row, list = words) { let s = 0; for (let i = 0, j = row * SIZE; i < SIZE; i++, j++) s += print[i] * list[j]; return s; }
const nearest = (print, from, to) => Array.from({ length: to - from }, (_, i) => [from + i, like(print, from + i)]).sort((a, b) => b[1] - a[1]);

const BOOK = 19, BOX = 21;
const FINE = THING_NAMES.length, LOGO = FINE + FINE_NAMES.length, PRODUCT = LOGO + BRANDS.length, TYPE = PRODUCT + BRANDS.length;
// Every exact type: its row in the list, and its make if it is a car.
const typeOf = [], typesFor = new Map();
for (const { of, names, makes, strict } of TYPES) {
  const from = typeOf.length;
  if (makes) for (const [make, models] of makes) for (const name of models) typeOf.push({ name, make }); else for (const name of names) typeOf.push({ name, strict });
  const rows = typeOf.slice(from).map((_, i) => TYPE + from + i);
  for (const k of of) typesFor.set(k, [...(typesFor.get(k) || []), ...rows]);
  for (const r of rows) typeOf[r - TYPE].rows = rows;
}
// More types from the page. kinds: for each one, the everyday things it can turn out to be.
function addTypes(list, kinds) {
  const from = typeOf.length, rows = list.map((_, i) => TYPE + from + i);
  list.forEach((t, i) => { typeOf.push({ ...t, rows }); for (const k of kinds[i]) typesFor.set(k, [...(typesFor.get(k) || []), rows[i]]); });
}
// How much more a picture looks like some plant than like anything else.
const GREEN = new Set([24, 26]);       // flower, plant
let greenRows = null;
function greenness(print) {
  greenRows ??= new Set([...GREEN].flatMap(k => [k, ...(FINER[k] || []).map(i => FINE + i), ...(typesFor.get(k) || [])]));
  let green = -1, other = -1;
  for (let i = 0; i < TYPE + typeOf.length; i++) {
    if (i >= LOGO && i < TYPE) continue;
    const s = like(print, i);
    if (greenRows.has(i)) { if (s > green) green = s; } else if (s > other) other = s;
  }
  return green - other;
}
const nameAt = i => i < FINE ? THING_NAMES[i] : i < LOGO ? FINE_NAMES[i - FINE] : typeOf[i - TYPE].name;
// Which of these names it is, and how sure that is from 0 to 1, given that it is one of them. The same name listed twice counts once.
function which(print, list) {
  const fits = list.map(i => [i, like(print, i)]).sort((a, b) => b[1] - a[1]), best = fits[0][1], byName = new Map(), byMake = new Map();
  let all = 0;
  for (const [i, s] of fits) {
    const name = nameAt(i), key = name.toLowerCase().replace(/ (cat|dog)$/, ''), make = i >= TYPE && typeOf[i - TYPE].make;
    if (byName.has(key)) continue;
    const w = Math.exp(100 * (s - best));
    byName.set(key, { name, like: s, share: w, strict: i >= TYPE && typeOf[i - TYPE].strict });
    if (make) byMake.set(make, (byMake.get(make) || 0) + w);
    all += w;
  }
  const names = [...byName.values()];
  for (const e of names) e.share /= all;
  const [make, w] = [...byMake].sort((a, b) => b[1] - a[1])[0] || [];
  return { names, make, makeShare: (w || 0) / all };
}
// Look-alikes on a shelf need a clearer winner.
const enough = q => q.share > (q.strict ? 0.5 : SURE_TYPE) + (zh ? 0.1 : 0);
const SURE_TYPE = 0.36, SURE_MAKE = 0.7;
// Brands printed in Chinese are looked up as they stand. A short one must be most of its line, since it may be an ordinary word.
function brandOn(lines) {
  const latin = brandIn(lines);
  if (latin || !zh) return latin;
  let best = null;
  for (const { text, sure, size } of lines) if (sure > 0.8) for (const [print, name] of zh.brands) {
    if (!text.includes(print) || (print.length < 3 && text.replace(/[^\p{L}\p{N}]/gu, '').length > print.length + 2)) continue;
    const score = print.length * Math.sqrt(size);
    if (!best || score > best.score) best = { brand: name, sure, score };
  }
  return best;
}
const wordsSeen = lines => !zh ? wordsOn(lines) : lines.filter(l => l.sure > 0.88 && /\p{Script=Han}{2}|\p{L}{3}/u.test(l.text) && l.size > 0.004).sort((a, b) => b.size - a.size).slice(0, 2).map(l => l.text);
function logoOn(print) {
  let best = -1, top = -9, next = -9;
  for (let i = 0; i < BRANDS.length; i++) {
    const s = like(print, LOGO + i) + 0.5 * like(print, PRODUCT + i);
    if (s > top) { next = top; top = s; best = i; } else if (s > next) next = s;
  }
  return { brand: BRANDS[best], score: top, gap: top - next };
}
function nameIt(print, { name, near, any }) {
  if (any) {
    const all = nearest(print, 2, LOGO), list = [];
    let kind = null;
    for (let i = 0; i < typeOf.length; i++) { const s = like(print, TYPE + i); if (!kind || s > kind[1]) kind = [TYPE + i, s]; }
    // An exact type wins when it fits as well as any plain name and stands out within its own family.
    if (kind[1] > Math.max(0.1, all[0][1] - 0.01)) {
      const { names, make, makeShare } = which(print, typeOf[kind[0] - TYPE].rows), [first, ...rest] = names, maybe = rest.filter(q => q.share > 0.06).slice(0, 3).map(q => q.name);
      if (enough(first)) return { name, exact: first.name, sure: first.like, clear: true, maybe, make: make && makeShare > SURE_MAKE ? make : null };
      if (make && makeShare > SURE_MAKE) return { name, exact: make + ' car', sure: first.like, clear: true, maybe: [first.name, ...maybe].slice(0, 3), make };
      list.push(...names.slice(0, 2).map(q => [q.name, q.like]));
    }
    const more = [];
    for (const [i, s] of all.slice(0, 12)) if (!more.some(q => q[0].toLowerCase() === nameAt(i).toLowerCase())) more.push([nameAt(i), s]);
    return { name, exact: more[0][0], sure: more[0][1], clear: more[0][1] > 0.12, maybe: [...new Set([...list, ...more.slice(1)].map(q => q[0]))].filter(n => n !== more[0][0]).slice(0, 3) };
  }
  let best = name, top = -99;
  // A flat printed package looks like a book from the front, so let the closer look decide between the two.
  const book = near?.find(q => q[0] === BOOK);
  if (book && !near.some(q => q[0] === BOX)) near = [...near, [BOX, book[1] - 2]];
  for (const [k, l] of near || []) {
    // How well the thing fits this name or any of its finer ones.
    const s = l + 50 * Math.max(like(print, k), ...(FINER[k] || []).map(i => like(print, FINE + i)));
    if (s > top) { top = s; best = k; }
  }
  const types = typesFor.get(best);
  if (types) {
    // Varieties, species, models and products, together with the finer names for this kind of thing.
    const own = like(print, best), { names, make, makeShare } = which(print, [...types, ...(FINER[best] || []).map(i => FINE + i)]), [first, ...rest] = names, clear = first.like > 0.1 && enough(first) && first.like - own > (first.strict && !first.name.toLowerCase().includes(THING_NAMES[best].toLowerCase()) ? 0.03 : 0.01);
    const maybe = names.filter(q => q.share > 0.05 && q.like > 0.08).slice(clear ? 1 : 0, 4).map(q => q.name);
    return { name: best, exact: clear ? first.name : null, sure: own, maybe, make: make && makeShare > SURE_MAKE && first.like > 0.1 ? make : null };
  }
  const own = like(print, best), kinds = (FINER[best] || []).map(i => [i, like(print, FINE + i)]).sort((a, b) => b[1] - a[1]);
  const [first, second] = kinds, sure = first && first[1] > 0.105 && first[1] - own > 0.008 && (!second || first[1] - second[1] > 0.006);
  return { name: best, exact: sure ? FINE_NAMES[first[0]] : null, sure: own, maybe: kinds.filter(k => k[1] > 0.09).slice(sure ? 1 : 0, 4).map(k => FINE_NAMES[k[0]]) };
}
// looks: [{ id, box, name, near, any, print, n, read }], print and n being what earlier looks at it added up to.
async function examine(source, looks, careful) {
  const seen = [];
  if (!looker) return seen;
  for (const look of looks) {
    let print = await fingerprint(source, look.box);
    if (look.print) print = unit(print.map((v, i) => v + look.print[i] * look.n));
    const out = { id: look.id, print, ...nameIt(print, look), brand: null, words: null };
    if (flora && look.plant) {
      out.green = GREEN.has(out.name) || (look.any && greenness(print) > (look.plant === 'asked' ? -0.028 : -0.01));
      if (out.green || look.plant === 'asked') out.plant = await plantIn(source, look.box, look.leaf, !careful);
    }
    if (look.any || (out.name !== PERSON && !NO_BRAND.has(out.name))) {
      const logo = logoOn(print);
      let lines = [];
      if (look.read) {
        lines = await readText(source, look.box, careful ? 640 : 480, careful ? 8 : 5);
        out.words = wordsSeen(lines);
        if (TITLED.has(out.name)) { seen.push(out); continue; }
        const said = brandOn(lines);
        if (said && (said.sure > 0.7 || said.brand === logo.brand)) out.brand = { name: said.brand, how: 'print' };
      }
      if (!out.brand && out.make) out.brand = { name: out.make, how: 'shape' };
      if (!out.brand && !TITLED.has(out.name) && logo.score > 0.2 && logo.gap > 0.02) out.brand = { name: logo.brand, how: 'logo' };
      // A small logo is lost in the whole picture of a thing, so look at the marked spots on their own.
      if (!out.brand && careful) for (const { spot } of lines.slice(0, 2)) {
        const close = logoOn(await fingerprint(source, spot, 1.6));
        if (close.score > 0.22 && close.gap > 0.03) { out.brand = { name: close.brand, how: 'logo' }; break; }
      }
    }
    seen.push(out);
  }
  return seen;
}

// How well this view fits each kind of place: { Kitchen: 0.09, ... }. '' stands for a view that shows no place.
async function where(source, area) {
  if (!looker) return null;
  const print = await printOf(source, area), fit = {};
  PLACES.forEach((name, i) => { fit[name] = Math.max(fit[name] ?? -1, like(print, i, places)); });
  return fit;
}
// Looks for one asked-for thing in a few spots of the view, for things the finder has no word for.
async function seek(source, { row, brand }, spots, area, read) {
  if (!looker) return null;
  if (brand && read) {
    const lines = await readText(source, area, 640, 10), l = lines.find(l => { const said = brandOn([l]); return said?.brand === brand && said.sure > 0.7; });
    if (l) return l.box;
  }
  let best = null, top = 0;
  for (const spot of spots) {
    const print = await fingerprint(source, spot, 1);
    if (brand) { const logo = logoOn(print); if (logo.brand === brand && logo.score > 0.2 && logo.gap > 0.02 && logo.score > top) { top = logo.score; best = spot; } continue; }
    // It must fit the asked-for name well, and better than nearly all of the other 2,600.
    const s = like(print, row);
    let better = 0;
    if (s > 0.11 && s > top) { for (let i = 2; i < LOGO && better < 3; i++) if (like(print, i) > s) better++; if (better < 3) { top = s; best = spot; } }
  }
  return best;
}

/* ---------- reading ---------- */

const PHOTO_MEAN = [0.485, 0.456, 0.406], PHOTO_STD = [0.229, 0.224, 0.225], BLUE_FIRST = [2, 1, 0];
async function readText(source, box, size, most = 8, tiny = false) {
  const W = source.width, H = source.height, x0 = Math.max(0, box[0] - box[2] * 0.03), y0 = Math.max(0, box[1] - box[3] * 0.03);
  const area = [x0, y0, Math.min(1 - x0, box[2] * 1.06), Math.min(1 - y0, box[3] * 1.06)], pw = area[2] * W, ph = area[3] * H, k = size / Math.max(pw, ph);
  const w = Math.max(32, Math.round(pw * k / 32) * 32), h = Math.max(32, Math.round(ph * k / 32) * 32);
  put(source, area, w, h);
  const map = (await finder.run({ [finder.inputNames[0]]: numbers(w, h, PHOTO_MEAN, PHOTO_STD, BLUE_FIRST) }))[finder.outputNames[0]].data;
  const lines = [];
  for (const [cx, cy, bw, bh, turn] of patches(map, w, h).filter(p => p[2] * p[3] > 0.0015 * w * h || Math.min(p[2], p[3]) > (tiny ? 7 : 14)).slice(0, most)) {
    const X = area[0] * W + cx * pw / w, Y = area[1] * H + cy * ph / h, lw = bw * pw / w, lh = bh * ph / h, side = Math.max(lw, lh), c = Math.abs(Math.cos(turn)), d = Math.abs(Math.sin(turn)), ow = lw * c + lh * d, oh = lw * d + lh * c;
    let got = await readLine(source, X, Y, lw, lh, turn);
    // Sideways print can run either way: if it reads badly, turn it round.
    if (got.sure < 0.7 && (Math.abs(turn) > 0.8 || lh > lw * 1.5)) { const other = await readLine(source, X, Y, lw, lh, turn, true); if (other.sure > got.sure) got = other; }
    lines.push({ ...got, size: bw * bh / (w * h), box: [(X - ow / 2) / W, (Y - oh / 2) / H, ow / W, oh / H], spot: [(X - side / 2) / W, (Y - side / 2) / H, side / W, side / H] });
  }
  return lines;
}
// Joins neighbouring text pixels into tilted boxes: [centre x, centre y, width, height, angle], biggest first.
function patches(map, w, h) {
  const done = new Uint8Array(w * h), out = [], queue = new Int32Array(w * h);
  for (let s = 0; s < w * h; s++) {
    if (done[s] || map[s] <= 0.3) continue;
    let n = 0, sum = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, l = w, r = 0, t = h, b = 0;
    queue[n++] = s; done[s] = 1;
    for (let i = 0; i < n; i++) {
      const p = queue[i], x = p % w, y = (p - x) / w;
      sum += map[p]; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y);
      for (const [q, ok] of [[p + 1, x < w - 1], [p - 1, x > 0], [p + w, y < h - 1], [p - w, y > 0]]) if (ok && !done[q] && map[q] > 0.3) { done[q] = 1; queue[n++] = q; }
    }
    if (n < 16 || sum / n < 0.55) continue;
    const mx = sx / n, my = sy / n, ew = r - l + 1, eh = b - t + 1;
    let a = 0.5 * Math.atan2(2 * (sxy / n - mx * my), (sxx - syy) / n - mx * mx + my * my);
    if (Math.abs(a) < 0.06 || Math.max(ew, eh) / Math.min(ew, eh) < 1.6) a = 0;
    if (Math.abs(Math.abs(a) - Math.PI / 2) < 0.06) a = Math.PI / 2;
    const c = Math.cos(a), d = Math.sin(a);
    let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
    for (let i = 0; i < n; i++) {
      const x = queue[i] % w - mx, y = Math.floor(queue[i] / w) - my, u = x * c + y * d, v = y * c - x * d;
      a0 = Math.min(a0, u); a1 = Math.max(a1, u); b0 = Math.min(b0, v); b1 = Math.max(b1, v);
    }
    const bw = a1 - a0 + 1, bh = b1 - b0 + 1, grow = bw * bh * 1.6 / (bw + bh), u = (a0 + a1) / 2, v = (b0 + b1) / 2;
    out.push([mx + c * u - d * v + 0.5, my + d * u + c * v + 0.5, bw + grow, bh + grow, a]);
  }
  return out.sort((p, q) => q[2] * q[3] - p[2] * p[3]);
}
async function readLine(source, x, y, w, h, turn, over = false) {
  if (h > w * 1.5) { [w, h] = [h, w]; turn += Math.PI / 2; }
  if (turn > Math.PI / 2 + 0.01) turn -= Math.PI;
  if (over) turn += Math.PI;
  const wide = Math.min(zh ? 1920 : 640, Math.max(48, Math.round(48 * w / h)));
  sheet(wide, 48); ink.fillStyle = '#808080'; ink.fillRect(0, 0, wide, 48);
  ink.translate(wide / 2, 24); ink.scale(wide / w, 48 / h); ink.rotate(-turn); ink.translate(-x, -y); ink.drawImage(source, 0, 0);
  const res = (await reader.run({ [reader.inputNames[0]]: numbers(wide, 48, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5], BLUE_FIRST, Math.max(zh ? 320 : 160, wide)) }))[reader.outputNames[0]];
  const [, steps, n] = res.dims, d = res.data;
  let text = '', sum = 0, count = 0, last = 0;
  for (let i = 0; i < steps; i++) {
    let best = 0, top = -1;
    for (let j = 0, q = i * n; j < n; j++, q++) if (d[q] > top) { top = d[q]; best = j; }
    if (best && best !== last) { text += letters[best]; sum += top; count++; }
    last = best;
  }
  return { text: text.trim(), sure: count ? sum / count : 0 };
}

// Everything printed in the picture, row by row in reading order: [{ text, sure }].
async function readAll(source) {
  const long = Math.max(source.width, source.height), lines = (await readText(source, [0, 0, 1, 1], Math.min(1472, Math.max(960, long)), 90, true))
    .filter(l => l.sure > 0.6 && /[\p{L}\p{N}]/u.test(l.text) && (l.sure > 0.85 || [...l.text].length > 1));
  // Upright columns are read from right to left, after the ordinary rows.
  const tall = l => l.box[3] * source.height > 1.8 * l.box[2] * source.width && [...l.text].length > 1, rows = [];
  for (const l of lines.filter(l => !tall(l)).sort((a, b) => a.box[1] + a.box[3] / 2 - b.box[1] - b.box[3] / 2)) {
    const mid = l.box[1] + l.box[3] / 2, row = rows.find(r => r.some(q => Math.abs(q.box[1] + q.box[3] / 2 - mid) < 0.45 * Math.min(q.box[3], l.box[3]) && Math.max(q.box[3], l.box[3]) < 1.9 * Math.min(q.box[3], l.box[3])));
    if (row) row.push(l); else rows.push([l]);
  }
  const columns = lines.filter(tall).sort((a, b) => b.box[0] - a.box[0]).map(l => [l]);
  return [...rows, ...columns].map(r => { r.sort((a, b) => a.box[0] - b.box[0]); return { text: r.map(l => l.text).join('  '), sure: Math.min(...r.map(l => l.sure)) }; });
}

// Brand names and logos anywhere in the picture, for signs and for things the finder has no word for.
async function scan(source) {
  if (!looker) return [];
  const lines = (await readText(source, [0, 0, 1, 1], 960, 14)).map(l => ({ ...l, size: Math.max(l.size, 0.01) })), marks = [];
  let looked = 0;
  for (const l of lines) {
    const said = brandOn([l]);
    if (said?.sure > 0.8) { marks.push({ name: said.brand, how: 'print', box: l.box }); continue; }
    if (looked++ > 4 || Math.min(l.spot[2] * source.width, l.spot[3] * source.height) < 40) continue;
    const close = logoOn(await fingerprint(source, l.spot, 1.6));
    if (close.score > 0.22 && close.gap > 0.03) marks.push({ name: close.brand, how: 'logo', box: l.box });
  }
  return marks;
}

/* ---------- jobs from the page ---------- */

const jobs = {
  init, openMore, openPlants,
  // area: what is on screen. parts: areas to search, as [x, y, w, h] from 0 to 1. looks: things to study in the same picture.
  async find({ bitmap, parts, area, looks = [], careful, want }) {
    const found = [];
    for (const part of parts) found.push({ part, found: await detect(bitmap, part, onGpu || careful ? 640 : 448, area) });
    return { found, seen: await examine(bitmap, looks, careful), spot: want ? await seek(bitmap, want, want.spots, area, want.read) : null };
  },
  look: ({ bitmap, looks }) => examine(bitmap, looks, true),
  scan: ({ bitmap }) => scan(bitmap),
  read: ({ bitmap }) => reader ? readAll(bitmap) : null,
  where: ({ bitmap, area }) => where(bitmap, area),
};

let line = Promise.resolve();       // one job at a time
onmessage = ({ data }) => {
  const go = async () => {
    try { postMessage({ type: 'done', job: data.job, result: await (data.op === 'fetchMore' ? fetchMore() : data.op === 'fetchPlants' ? fetchPlants() : jobs[data.op](data)) }); }
    catch (e) { postMessage({ type: 'failed', job: data.job, message: String(e?.message || e) }); }
    finally { data.bitmap?.close(); }
  };
  if (data.op === 'fetchMore' || data.op === 'fetchPlants') go(); else line = line.then(go);     // downloading does not hold up the camera
};
