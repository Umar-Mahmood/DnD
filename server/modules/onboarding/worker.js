// Worker thread: renders the demo map off the main event loop (~4 s of CPU).
import { parentPort } from 'node:worker_threads';
import { renderDemoMap } from './mapgen.js';

const png = renderDemoMap();
parentPort.postMessage(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength), []);
