// Loads the compressed village bundle from small base64 parts and starts the app.
(async () => {
  const parts = ["00","01","02","03","04","05","06","07","08","09","10","11","12","13","14","15","16","17","18","19","20","21","22","23","24","25","26","27","28","29","30","31","32","33"];
  let b64 = '';
  for (const part of parts) {
    const res = await fetch(`./v2/bundle-${part}.b64`);
    if (!res.ok) throw new Error(`Could not load bundle-${part}.b64 (${res.status})`);
    b64 += (await res.text()).replace(/\s+/g, '');
  }
  const bin = atob(b64);
  const gz = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
  const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
  const code = await new Response(stream).text();
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  await import(url);
})().catch((err) => {
  console.error(err);
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = '<div style="font-family:system-ui,sans-serif;padding:32px 20px;text-align:center;color:#17351f">' +
      '<h1>🏡 The village could not load</h1>' +
      '<p>Please refresh the page in an up-to-date browser. If it still fails, the full source is at ' +
      '<a href="https://github.com/No-name-required/Ai-Town">github.com/No-name-required/Ai-Town</a>.</p></div>';
  }
});
