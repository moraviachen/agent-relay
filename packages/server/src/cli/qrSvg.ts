import { createRequire } from 'node:module';

// qrcode-terminal (already a dependency) bundles a QR encoder; reuse it to draw an SVG.
const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode') as new (
  typeNumber: number,
  level: number,
) => { addData(text: string): void; make(): void; getModuleCount(): number; isDark(r: number, c: number): boolean };
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as { M: number };

/** Black-on-white SVG QR code with a quiet zone, scaled by the browser. */
export function qrSvg(text: string): string {
  const qr = new QRCode(-1, QRErrorCorrectLevel.M);
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const size = count + quiet * 2;
  let path = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

export function pairingPage(url: string): string {
  const escaped = url.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Pair Agent Relay</title>
<meta name="referrer" content="no-referrer">
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f5f2;font:16px -apple-system,system-ui,sans-serif;color:#1c1d1f}
  main{text-align:center;padding:24px}
  .qr{width:min(70vmin,520px);padding:16px;background:#fff;border-radius:20px;box-shadow:0 4px 24px rgb(0 0 0/10%)}
  h1{font-size:22px;margin:0 0 6px} p{color:#5d5f63;margin:6px 0}
  code{font-size:12px;word-break:break-all;color:#8b8d91}
</style></head><body><main>
<h1>Scan with the Relay app</h1>
<p>Open Relay on your phone → <strong>Scan QR code</strong>.</p>
<div class="qr">${qrSvg(url)}</div>
<p>Anyone with this code can control agents on your Mac. Close this tab when you're done.</p>
<code>${escaped}</code>
</main></body></html>`;
}
