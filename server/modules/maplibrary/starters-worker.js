// Worker thread: renders the starter maps off the main event loop (~0.5 s of CPU each).
import { parentPort, workerData } from 'node:worker_threads';
import { renderStarterFiles } from './starters.js';

for (const id of workerData.ids) {
  const { image, thumb, w, h } = renderStarterFiles(id, workerData.scale ?? 1);
  const out = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  parentPort.postMessage({ id, image: out(image), thumb: out(thumb), w, h });
}
