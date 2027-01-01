// Real worker_threads transport for the production classic Worker and modules.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
globalThis.self = { postMessage: (message, transfer) => parentPort.postMessage(message, transfer) };
globalThis.fetch = async () => {
    const bytes = fs.readFileSync(workerData.data);
    return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } });
};
await import(pathToFileURL(workerData.worker));
parentPort.on('message', (data) => self.onmessage({ data }));
