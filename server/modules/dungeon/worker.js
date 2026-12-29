// Worker thread: regenerate a dungeon from its recipe and render the scene
// image (+ a small thumbnail) as PNG, off the main event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { generateDungeon } from '../../../public/js/modules/dungeon-gen.js';
import { renderDungeon } from '../../../public/js/modules/dungeon-render.js';
import { encodePng } from './png.js';

try {
  const { recipe, cellPx, thumbPx } = workerData;
  const layout = generateDungeon(recipe);
  const img = renderDungeon(layout, { cellPx });
  const png = encodePng(img);
  const thumb = encodePng(renderDungeon(layout, { cellPx: thumbPx }), { level: 6 });
  const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const out = { png: ab(png), thumb: ab(thumb), width: img.width, height: img.height, cellPx: img.cellPx };
  parentPort.postMessage(out, [out.png, out.thumb]);
} catch (err) {
  parentPort.postMessage({ error: String(err?.message ?? err) });
}
