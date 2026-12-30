/**
 * Zero-dependency HTTP load test script (alternative to k6 / autocannon).
 * Usage: node scripts/load-test.mjs http://127.0.0.1:8080/api/health/live 20 100
 */
const targetUrl = process.argv[2] || 'http://127.0.0.1:8080/api/health/live';
const concurrency = Math.max(1, Number(process.argv[3] || 10));
const totalRequests = Math.max(concurrency, Number(process.argv[4] || 100));

let completed = 0;
let okCount = 0;
let failCount = 0;
let nextIndex = 0;
const latencies = [];
const startedAll = Date.now();

async function worker() {
  while (nextIndex < totalRequests) {
    nextIndex += 1;
    const t0 = performance.now();
    try {
      const res = await fetch(targetUrl);
      if (res.ok) okCount += 1;
      else failCount += 1;
      await res.arrayBuffer();
    } catch {
      failCount += 1;
    }
    latencies.push(performance.now() - t0);
    completed += 1;
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
const elapsedSec = (Date.now() - startedAll) / 1000;
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]?.toFixed(2) || '0';

console.log(JSON.stringify({
  targetUrl,
  concurrency,
  totalRequests: completed,
  okCount,
  failCount,
  rps: Number((completed / Math.max(0.001, elapsedSec)).toFixed(1)),
  latencyMs: { p50: Number(pct(50)), p95: Number(pct(95)), p99: Number(pct(99)) },
}, null, 2));
