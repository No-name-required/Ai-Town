export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return Response.json({ ok: true, note: 'Village simulation runs in the browser; this endpoint is a placeholder for future agent API keys.' });
    }
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404) {
      const idx = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin)));
      return idx;
    }
    return res;
  }
};
