// Loads the village bundle from its base64 parts and starts the app.
// (Parts keep each file small enough for the GitHub upload tool.)
(async () => {
  const parts = ['00', '01', '02', '03'];
  let b64 = '';
  for (const part of parts) {
    const res = await fetch(`./app-part-${part}.b64`);
    if (!res.ok) throw new Error(`Could not load app-part-${part}.b64 (${res.status})`);
    b64 += (await res.text()).replace(/\s+/g, '');
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
  await import(url);
})().catch((err) => {
  console.error(err);
  const root = document.getElementById('root');
  if (root) {
    root.innerHTML = '<div style="font-family:system-ui,sans-serif;padding:32px 20px;text-align:center;color:#17351f">' +
      '<h1>🏡 The village could not load</h1>' +
      '<p>Please refresh the page. If it still fails, the full source is at ' +
      '<a href="https://github.com/No-name-required/Ai-Town">github.com/No-name-required/Ai-Town</a>.</p></div>';
  }
});
