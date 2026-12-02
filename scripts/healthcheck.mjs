const port = Number(process.env.EMMA_PORT || 3000);
const host = process.env.EMMA_HOST || '127.0.0.1';
const response = await fetch(`http://${host}:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
if (!response.ok) throw new Error(`Health check failed with HTTP ${response.status}`);
console.log(await response.text());
