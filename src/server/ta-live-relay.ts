// MSU: pass-through for TournamentAssistant live replays (src/modules/live/ta-live.ts).
//
//   ws://<this server>/ta-live/<host>[:<port>]/u/<platformId>   ->   wss://<host>:<port>/live/u/<platformId>
//
// A viewer page connects to its own origin and this server relays what TA sends (TA's /live sockets only ever send;
// nothing from the page is passed on). Why not straight from the page: a TA server run locally has a self-signed
// certificate, which a browser refuses for a websocket without ever asking; and a page served over plain http on
// 127.0.0.1 keeps working whatever the TA server's certificate is.
//
// What it may connect to (environment of this server):
//   TA_LIVE_HOSTS            comma-separated host or host:port it may relay to; `*` for any.
//                            Default: server.tournamentassistant.net (TA's public server).
//   TA_LIVE_INSECURE_HOSTS   comma-separated host or host:port whose certificate is NOT checked (and which are
//                            allowed). For a local TA server with its self-signed certificate only; empty by default,
//                            so nothing is ever trusted unchecked unless this is set.
// The port defaults to 8676 (TA's websocket port). An entry without a port covers every port of that host.
import { defineWebSocketHandler } from 'nitro/h3';
import WebSocket from 'ws';

const DEFAULT_PORT = '8676';
const DEFAULT_HOSTS = 'server.tournamentassistant.net';
const PATH = /^\/ta-live\/((?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:]+\]))(?::(\d{1,5}))?\/u\/([A-Za-z0-9_.-]{1,128})$/;
/** How often the TA side is pinged; two unanswered and it is taken for dead (the page then reconnects). */
const PING_MS = 15_000;

interface Target {
  host: string;
  port: string;
  platformId: string;
  insecure: boolean;
}

function hostList(name: string, fallback = '') {
  return (process.env[name]?.trim() || fallback)
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
}

function listed(list: string[], host: string, port: string) {
  return list.includes(host) || list.includes(`${host}:${port}`);
}

/** The TA socket a request asks for, or why not. */
export function taLiveRelayTarget(pathname: string): Target | { status: number; message: string } {
  const match = PATH.exec(pathname);
  if (match === null) return { status: 400, message: 'expected /ta-live/<host>[:<port>]/u/<platformId>' };
  const host = (match[1] ?? '').toLowerCase();
  const port = match[2] ?? DEFAULT_PORT;
  if (Number(port) < 1 || Number(port) > 65_535) return { status: 400, message: 'bad port' };
  const insecure = listed(hostList('TA_LIVE_INSECURE_HOSTS'), host, port);
  const allowed = hostList('TA_LIVE_HOSTS', DEFAULT_HOSTS);
  if (!insecure && !allowed.includes('*') && !listed(allowed, host, port)) {
    return { status: 403, message: `${host}:${port} is not in TA_LIVE_HOSTS` };
  }
  return { host, port, platformId: match[3] ?? '', insecure };
}

const upstreams = new Map<string, { socket: WebSocket; ping: ReturnType<typeof setInterval> }>();

function drop(peerId: string) {
  const upstream = upstreams.get(peerId);
  if (upstream === undefined) return;
  upstreams.delete(peerId);
  clearInterval(upstream.ping);
  upstream.socket.removeAllListeners();
  upstream.socket.on('error', () => undefined);
  upstream.socket.terminate();
}

export default defineWebSocketHandler({
  upgrade(request) {
    const target = taLiveRelayTarget(new URL(request.url).pathname);
    if ('status' in target) return new Response(target.message, { status: target.status });
    return undefined;
  },
  open(peer) {
    const target = taLiveRelayTarget(new URL(peer.request.url).pathname);
    if ('status' in target) {
      peer.close(1008, target.message);
      return;
    }
    const socket = new WebSocket(`wss://${target.host}:${target.port}/live/u/${target.platformId}`, {
      handshakeTimeout: 10_000,
      // only for hosts named in TA_LIVE_INSECURE_HOSTS: a local TA server's self-signed certificate
      rejectUnauthorized: !target.insecure,
    });
    let alive = true;
    const ping = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!alive) {
        peer.close(1011, 'TA server stopped answering');
        drop(peer.id);
        return;
      }
      alive = false;
      socket.ping();
    }, PING_MS);
    upstreams.set(peer.id, { socket, ping });
    socket.on('pong', () => {
      alive = true;
    });
    socket.on('message', (data, isBinary) => {
      alive = true;
      if (!isBinary) return;
      peer.send(Array.isArray(data) ? Buffer.concat(data) : data);
    });
    socket.on('close', (code) => {
      drop(peer.id);
      // 1005/1006 and the like cannot be sent on; the page reconnects on any close
      peer.close(code >= 3000 && code <= 4999 ? code : 1011, 'TA server closed the connection');
    });
    socket.on('error', (error) => {
      console.warn(`ta-live relay: ${target.host}:${target.port}: ${error.message}`);
      drop(peer.id);
      peer.close(1011, 'TA server not reachable');
    });
  },
  close(peer) {
    drop(peer.id);
  },
  error(peer) {
    drop(peer.id);
  },
});
