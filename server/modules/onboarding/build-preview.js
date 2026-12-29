// Regenerates the landing page's board preview from the demo map generator:
//   node server/modules/onboarding/build-preview.js
// Half size, colours quantised to steps of 8 so the PNG stays small (~120 KB).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderDemoRaster, encodePng } from './mapgen.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const out = path.join(root, 'public', 'img', 'landing', 'board-preview.png');
const raster = renderDemoRaster(0.5);
for (let i = 0; i < raster.rgb.length; i++) raster.rgb[i] = Math.min(255, Math.round(raster.rgb[i] / 8) * 8);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, encodePng(raster));
console.log(`wrote ${out} (${raster.w}x${raster.h})`);
