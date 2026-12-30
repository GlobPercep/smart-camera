// The plant expert of the Chinese app: tells more than 18,000 kinds of flowers, trees, crops and houseplants apart (BioCLIP).
// things-worker.js hands it its files, already checked against their checksums, and a way to look at a picture.
const SIZE = 512, SHARP = 100;
const MEAN = [0.48145466, 0.4578275, 0.40821073], STD = [0.26862954, 0.26130258, 0.27577711];
const SURE = { kind: 0.75, genus: 0.8, family: 0.8 };       // how sure it must be to say the exact kind, or only the wider group

// names: families [latin, simplified, traditional], genera [latin, simplified, traditional, family, poisonous],
// kinds [latin, simplified, traditional, genus, how often it is met, 1 if it stands for a whole genus, weight of its row].
// files: { look, prints, names, check }. tools: { open(bytes, gpu), numbers, put, square, picture() }.
export async function plantExpert({ look, prints, names, check }, { open, numbers, put, square, picture }, gpu) {
  const { families, genera, kinds } = names, n = kinds.length, known = Float32Array.from(new Int8Array(check.buffer, check.byteOffset, SIZE));
  const rows = new Int8Array(prints.buffer, prints.byteOffset, prints.length), scale = new Float32Array(n);
  if (rows.length !== n * SIZE) throw new Error('The plant list does not fit its prints');
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * SIZE, end = j + SIZE; j < end; j++) s += rows[j] * rows[j]; scale[i] = kinds[i][6] / 1000 / Math.sqrt(s); }
  const unit = v => { let s = 0; for (const x of v) s += x * x; s = 1 / (Math.sqrt(s) || 1); return v.map(x => x * s); };
  let eye = null;
  async function see(source, part) {
    put(source, part, 224);
    return unit(Float32Array.from((await eye.run({ pixel_values: numbers(224, 224, MEAN, STD) })).print.data));
  }
  const right = async () => { const a = await see(await picture(), [0, 0, 1, 1]), b = unit(known); return a.reduce((s, v, i) => s + v * b[i], 0) > 0.93; };
  if (gpu) try { eye = await open(look, true); let good = await right(); const t = performance.now(); good &&= await right() && performance.now() - t < 1500; if (!good) eye = null; } catch (e) { console.warn('The plant expert will use the processor:', e); eye = null; }
  if (!eye) { eye = await open(look, false); if (!await right()) throw new Error('The plant expert gives wrong answers here'); }

  // The plant in a square, the whole of it, and its middle from nearer by. One look is quicker, for the moving picture.
  async function print(source, box, quick) {
    const views = [square(source, box, 1)];
    if (!quick) { const [x, y, w, h] = views[0], k = 0.65; views.push(box, [x + w * (1 - k) / 2, y + h * (1 - k) / 2, w * k, h * k]); }
    const sum = new Float32Array(SIZE);
    for (const v of views) (await see(source, v)).forEach((x, i) => { sum[i] += x; });
    return unit(sum);
  }
  const same = (a, b) => a[1] === b[1] && a[3] === b[3];
  function name(print) {
    const fit = new Float32Array(n);
    let top = -1e9;
    for (let i = 0, j = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < SIZE; k++, j++) s += print[k] * rows[j];
      fit[i] = SHARP * s * scale[i] + kinds[i][4] / 10;       // how well it fits, and how often that plant is met
      if (fit[i] > top) top = fit[i];
    }
    let all = 0;
    const share = fit.map(f => { const p = Math.exp(f - top); all += p; return p; }), near = [], genus = new Map(), family = new Map();
    for (let i = 0; i < n; i++) {
      const p = share[i] / all;
      if (p < 1e-5) continue;
      const g = kinds[i][3], f = genera[g][3];
      genus.set(g, (genus.get(g) || 0) + p); family.set(f, (family.get(f) || 0) + p);
      const twin = near.find(q => same(kinds[q.i], kinds[i]));       // two plants with one everyday name count together
      if (twin) { if (p > twin.best) { twin.best = p; twin.i = i; } twin.p += p; } else near.push({ i, p, best: p });
    }
    near.sort((a, b) => b.p - a.p);
    const most = map => [...map].sort((a, b) => b[1] - a[1])[0];
    const first = near[0], kind = kinds[first.i], [g, gp] = most(genus), [f, fp] = most(family);
    const out = {
      sure: first.p, level: null, name: null, latin: null, family: null,
      maybe: near.slice(0, 5).filter(q => q.p > 0.02).map(q => ({ name: [kinds[q.i][1], kinds[q.i][2]], latin: kinds[q.i][0], toxic: !!genera[kinds[q.i][3]][4], family: families[genera[kinds[q.i][3]][3]].slice(1), share: +q.p.toFixed(3) })),
    };
    if (first.p >= SURE.kind && !kind[5]) Object.assign(out, { level: 'kind', name: [kind[1], kind[2]], latin: kind[0], toxic: !!genera[kind[3]][4], family: families[genera[kind[3]][3]].slice(1) });
    else if (gp >= SURE.genus && genera[g][1]) Object.assign(out, { level: 'genus', name: genera[g].slice(1, 3), latin: genera[g][0], toxic: !!genera[g][4], family: families[genera[g][3]].slice(1) });
    else if (fp >= SURE.family && families[f][1]) Object.assign(out, { level: 'family', name: families[f].slice(1), latin: families[f][0], family: families[f].slice(1) });
    return out;
  }
  return { print, name, unit };
}
