/** Drives Orca's real screens with the real bitmap fonts, and reads back what they draw. */
const fs = require('node:fs');
const path = require('node:path');
const { appLoader } = require('../helpers/shell-env.cjs');
const { bordered } = require('../helpers/viewport.cjs');
const { GrayImage } = require('../../.test-build/app/graphics/image.js');

const TERMINUS = path.resolve(__dirname, '../../app/fonts/terminus');
const { BdfFont } = appLoader({})('graphics/bdffont');
const fonts = new Map();
function font(name) {
  if (!fonts.has(name)) fonts.set(name, BdfFont.parse(fs.readFileSync(path.join(TERMINUS, `ter-u${name}.bdf`), 'utf8')));
  return fonts.get(name);
}

const SIZES = { compact: ['12n', '14n'], standard: ['14n', '16n'], large: ['20n', '24n'] };
const BAND = { width: 576, height: 288 };

function surface(size = 'standard', { width, height } = BAND) {
  const [small, body] = SIZES[size];
  return { viewport: bordered(width, height), fonts: { small: font(small), body: font(body) } };
}

/** Paint a screen. `text` holds each string drawn, with where; `out` lists any that leave the surface. */
function frame(screen, at = surface()) {
  const { width, height } = at.viewport;
  const image = new GrayImage(width, height, 0);
  const drawn = [];
  const draw = image.drawText.bind(image);
  image.drawText = (face, x, y, text, value) => { drawn.push({ text, x, y, width: face.measureText(text), height: face.lineHeight }); draw(face, x, y, text, value); };
  screen.paint(image, at);
  return { image, drawn, text: drawn.map((entry) => entry.text).join('\n'),
    out: drawn.filter((entry) => entry.x < 0 || entry.y < 0 || entry.x + entry.width > width || entry.y + entry.height > height) };
}

/** Save a frame as a PNG in ORCA_FRAMES, when that is set. */
function capture(name, painted) {
  const folder = process.env.ORCA_FRAMES;
  if (!folder) return;
  const { width, height } = painted.image;
  const flat = new GrayImage(width, height, 0);
  painted.image.bakeDrawsInto(flat, 0, 0);
  flat.pixels.forEach((_, index) => { flat.pixels[index] = Math.max(flat.pixels[index], painted.image.pixels[index]); });
  const rgba = new Uint8Array(width * height * 4);
  flat.pixels.forEach((value, index) => rgba.set([0, value, 0, 255], index * 4));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.png`), Buffer.from(require('upng-js').encode([rgba.buffer], width, height, 0)));
}

module.exports = { surface, frame, capture, SIZES };
