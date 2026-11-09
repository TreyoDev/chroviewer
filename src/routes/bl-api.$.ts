import { createFileRoute } from '@tanstack/react-router';

// MSU: BeatLeader's API only allows browser requests from origins it knows (watch.scoresaber.com, …), so a
// self-hosted viewer asks this server instead, which forwards plain GETs to api.beatleader.com.
// Build with VITE_BEATLEADER_API_URL=http://127.0.0.1:4000/bl-api (the MSU stack's compose file does).
const UPSTREAM = 'https://api.beatleader.com';

export const Route = createFileRoute('/bl-api/$')({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const path = params._splat ?? '';
        if (!/^[A-Za-z0-9/_.-]*$/.test(path) || path.includes('..')) return new Response('bad path', { status: 400 });
        const query = new URL(request.url).search;
        const upstream = await fetch(`${UPSTREAM}/${path}${query}`, { headers: { accept: 'application/json' } }).catch(
          () => null,
        );
        if (!upstream) return new Response('BeatLeader is not reachable', { status: 502 });
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
            'cache-control': 'public, max-age=60',
            // the overlay loads its viewers from several local addresses (one browser process each), and they all
            // use this one pass-through; it only ever forwards public BeatLeader GETs
            'access-control-allow-origin': '*',
          },
        });
      },
    },
  },
});
