// F-040 bench, step 1: writes map.jpg (8000x8000) and p0-2.png portraits to the current directory.
import { createRequire } from 'node:module';
// playwright-core is not a project dependency: install it in the directory you run from
// (npm i playwright-core) and point CHROME at a Chrome/Chromium binary.
const pw = await import(createRequire(`${process.cwd()}/`).resolve('playwright-core'));
const chromium = pw.chromium ?? pw.default.chromium;
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
import fs from 'node:fs';
const b = await chromium.launch({ executablePath: CHROME });
const p = await b.newPage();
const out = await p.evaluate(async () => {
  const S = 8000, c = new OffscreenCanvas(S, S), g = c.getContext('2d');
  let seed = 7; const r = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  g.fillStyle = '#3a3026'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 4000; i++) { g.fillStyle = `hsl(${30 + r() * 20},${20 + r() * 20}%,${20 + r() * 25}%)`; g.fillRect(r() * S, r() * S, 40 + r() * 300, 40 + r() * 300); }
  for (let i = 0; i < 1500; i++) { g.strokeStyle = `rgba(0,0,0,${r() * 0.5})`; g.lineWidth = 2 + r() * 8; g.beginPath(); g.arc(r() * S, r() * S, 10 + r() * 120, 0, 7); g.stroke(); }
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  const toB64 = async (bl) => { const u = new Uint8Array(await bl.arrayBuffer()); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
  const portraits = [];
  for (let k = 0; k < 3; k++) { const pc = new OffscreenCanvas(256, 256), pg = pc.getContext('2d'); pg.fillStyle = ['#a33', '#3a6', '#36a'][k]; pg.fillRect(0, 0, 256, 256); pg.fillStyle = '#fff'; pg.beginPath(); pg.arc(128, 100, 60, 0, 7); pg.fill(); pg.fillRect(60, 170, 136, 86); portraits.push(await toB64(await pc.convertToBlob({ type: 'image/png' }))); }
  return { map: await toB64(blob), portraits };
});
fs.writeFileSync('map.jpg', Buffer.from(out.map, 'base64'));
out.portraits.forEach((s, i) => fs.writeFileSync(`p${i}.png`, Buffer.from(s, 'base64')));
console.log('map bytes', fs.statSync('map.jpg').size);
await b.close();
