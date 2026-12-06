// Worker entry point. Gmail Connect (src/index.js) is left exactly as it runs in production:
// every request and cron that is not Hotmail's is handed to it unchanged. Hotmail paths and the
// separate hourly Hotmail cron go to src/ms/.
import gmail, { handle as gmailHandle } from './index.js';
import { HOTMAIL_CRON } from './ms/config.js';
import { msCronTick } from './ms/forwarding.js';
import { handleMs, isMsPath } from './ms/routes.js';

const errorResponse = () => new Response(JSON.stringify({ error: 'Unexpected server error.' }), {
  status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

// Used by tests to drive both apps with a fake fetch.
export async function route(request, env, ctx, fetchImpl = fetch) {
  return isMsPath(new URL(request.url).pathname) ? handleMs(request, env, ctx, fetchImpl) : gmailHandle(request, env, ctx, fetchImpl);
}

export default {
  async fetch(request, env, ctx) {
    if (!isMsPath(new URL(request.url).pathname)) return gmail.fetch(request, env, ctx);
    try {
      return await handleMs(request, env, ctx);
    } catch (e) {
      console.error('Hotmail error:', String(e?.message || e));
      return errorResponse();
    }
  },
  async scheduled(event, env, ctx) {
    if (event.cron === HOTMAIL_CRON) {
      ctx.waitUntil(msCronTick(env).then(r => console.log('Hotmail check', JSON.stringify(r))).catch(e => console.error('Hotmail check failed:', String(e?.message || e))));
      return;
    }
    return gmail.scheduled(event, env, ctx);
  },
};
