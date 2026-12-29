# Smart camera

A phone app that names what it sees. Point it at something and its name appears in large letters. Everything else in view gets a small label that stays on it as you move.

- Finds 365 everyday things and gives many of them an exact name from about 2,200 more.
- Tells apart 2,600 exact types: about 780 car models, fruit and vegetable varieties, plants, flowers, trees, birds, dog and cat breeds, foods, shoes, devices and kinds of packaged product. When it is not sure it says the make or "Maybe", or keeps to the plain name.
- Finds things for you: tap Find, say what you are looking for, and move the phone around.
- Says what kind of place you are in when that is clear.
- Recognises 958 brands by their logo, and reads the words printed on a product. Brands on no list still show up as the words it read.
- Learns your own people and belongings when you name them, and remembers where it last saw your belongings.
- Works without internet after the first start. Installed copies update themselves the next time or two they are opened online.

## Put it on your phone

Open the app's web address (HTTPS) on your phone.

- iPhone: in Safari, tap Share, then Add to Home Screen.
- Android: in Chrome, open the app's Settings and tap Install app.

The first start downloads about 125 to 160 MB, so use Wi-Fi. The camera is usable after the first part; brands, exact names and faces arrive a little later.

## Try it on a computer

    python3 -m http.server 8000

Run that in this folder and open http://localhost:8000. Browsers only allow the camera on `localhost` or over HTTPS.

## What to expect

It makes mistakes, mostly with small, dark or half-hidden things. Exact types are strongest for cars, flowers, dogs and cats, and weakest for goods on a crowded shelf. A brand is only named when the logo or the print is clear, so it will often leave the brand out. Do not use it where a wrong name could cause harm, such as for medicines, mushrooms or allergies.

## Privacy and safety

- Pictures are examined on the device. This version has no server, account, analytics or advertising.
- The page carries a content security policy that lets it load only its own files. The worker that sees the pictures also refuses requests to any other address.
- The object models and engine are checked against the SHA-256 sums in `things-worker.js` every time they load. A changed file is refused.
- `CHECKSUMS.txt` lists every library and model file. Check them with `sha256sum -c CHECKSUMS.txt`.
- Taught names are stored in this browser only, as numbers plus a small thumbnail. Known, then Forget, removes them.
- For each belonging you teach it, it also keeps one small picture of where it was last seen, in this browser only. Turn this off in Settings, which also deletes those pictures. It does not do this for people.
- "Name everything" and "Ask Claude" exist only when the page is opened on claude.ai. They send one still picture to Claude when tapped.

## Files

- `app.js`: camera, tracking, labels, teaching, saving
- `things-worker.js`: finding, exact names, brands, reading
- `names.js`, `types.js`, `brands.js`, `places.js`: the names people see, and matching print to brands
- `sw.js`, `app.webmanifest`, `icons/`: installing and offline use. Raise `RELEASE` in `sw.js` with every change, and `VERSION` when a file in `lib/` or `models/` is replaced.

Models over 25 MB are stored in numbered parts, for example `look.1.bin` to `look.3.bin`. Joined in order they are the original file.

## Where the libraries and models come from

| File | Source | Licence |
| --- | --- | --- |
| `lib/ort-*` | npm `onnxruntime-web` 1.31.1, renamed, source map comments removed | MIT |
| `lib/face-api.js`, face models | npm `@vladmandic/face-api` 1.7.15 | MIT |
| `lib/sora.woff2` | npm `@fontsource-variable/sora` 6.0.1 | OFL |
| `models/things-*` | Hugging Face `onnx-community/dfine_m_obj365-ONNX`, revision `f78e6984` (fp16 and quantized); D-FINE trained on Objects365 | Apache 2.0 |
| `models/look` | Hugging Face `onnx-community/siglip2-base-patch32-256-ONNX`, revision `7efccb86` (vision, q4f16); Google SigLIP 2 | Apache 2.0 |
| `models/text-find` | Hugging Face `PaddlePaddle/PP-OCRv5_mobile_det_onnx`, revision `e6f4fa85` | Apache 2.0 |
| `models/text-read`, `models/letters.json` | Hugging Face `PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx`, revision `89d3a50e` | Apache 2.0 |
| `models/words.bin`, `types.bin`, `places.bin` | made for this app: the names in `names.js`, `brands.js`, `types.js` and `places.js`, turned into numbers by the SigLIP 2 text model | |

The `onnx-community` files are conversions; the licences above are those of the original projects.

Brand names belong to their owners. This app is not connected to any of them.
