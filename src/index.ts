import type { Env } from './types';
import { runCleanup } from './cron';
import { errorResponse, methodNotAllowed, securityHeaders, withHeaders } from './lib/http';
import { handleAdmin } from './routes/admin';
import type { RouteContext } from './lib/router';
import { findRoute } from './lib/router';
import { publicRoutes } from './routes/public';

const PAGES: Record<string, { asset: string; camera: boolean }> = {
  '/': { asset: '/index.html', camera: false },
  '/index.html': { asset: '/index.html', camera: false },
  '/admin': { asset: '/admin.html', camera: false },
  '/admin/': { asset: '/admin.html', camera: false },
  '/admin.html': { asset: '/admin.html', camera: false },
  '/capture.html': { asset: '/capture.html', camera: true },
  '/privacidade': { asset: '/privacidade.html', camera: false },
  '/privacy': { asset: '/privacidade.html', camera: false },
  '/privacidade.html': { asset: '/privacidade.html', camera: false },
  '/404.html': { asset: '/404.html', camera: false },
};

async function fetchAsset(env: Env, url: URL, assetPath: string, method: string): Promise<Response> {
  const assetUrl = new URL(assetPath, url.origin);
  const assetRequest = new Request(assetUrl.toString(), {
    method: method === 'HEAD' ? 'HEAD' : 'GET',
    headers: { Accept: '*/*' },
  });
  return env.ASSETS.fetch(assetRequest);
}

async function servePage(env: Env, url: URL, assetPath: string, camera: boolean, method: string): Promise<Response> {
  let response = await fetchAsset(env, url, assetPath, method);
  if (response.status === 404) {
    response = await fetchAsset(env, url, '/404.html', method);
    if (response.status === 404) {
      return new Response('Página não encontrada.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', ...securityHeaders({ html: true }) },
      });
    }
    response = withHeaders(response, {
      ...securityHeaders({ html: true, camera, https: url.protocol === 'https:' }),
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
    });
    return new Response(response.body, { status: 404, headers: response.headers });
  }

  const headers = securityHeaders({ html: true, camera, https: url.protocol === 'https:' });
  return withHeaders(response, {
    ...headers,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, must-revalidate',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  });
}

async function serveStatic(env: Env, url: URL, method: string): Promise<Response> {
  const response = await fetchAsset(env, url, url.pathname, method);
  if (response.status === 404) {
    const notFound = await servePage(env, url, '/404.html', false, method);
    return new Response(notFound.body, { status: 404, headers: notFound.headers });
  }
  return withHeaders(response, {
    ...securityHeaders({ html: false, https: url.protocol === 'https:' }),
    'Cache-Control': 'public, max-age=300',
  });
}

async function routeApi(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/api/admin/')) {
    return handleAdmin(req, env, url);
  }
  if (url.pathname.startsWith('/api/public/')) {
    const match = findRoute<RouteContext>(publicRoutes, req.method, url.pathname);
    if (!match) {
      return new Response(
        JSON.stringify({ error: { code: 'not_found', message: 'Endpoint não encontrado.' } }),
        { status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } },
      );
    }
    if ('methodMismatch' in match) throw methodNotAllowed();
    return match.route.handler({ req, env, url, params: match.params });
  }
  return new Response(
    JSON.stringify({ error: { code: 'not_found', message: 'Endpoint não encontrado.' } }),
    { status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    try {
      let response: Response;

      if (url.pathname.startsWith('/api/')) {
        response = await routeApi(request, env, url);
      } else {
        if (method !== 'GET' && method !== 'HEAD') throw methodNotAllowed();

        if (url.pathname.startsWith('/c/')) {
          response = await servePage(env, url, '/capture.html', true, method);
        } else {
          const page = PAGES[url.pathname];
          if (page) {
            response = await servePage(env, url, page.asset, page.camera, method);
          } else if (url.pathname === '/login' || url.pathname === '/login/') {
            response = Response.redirect(new URL('/', url).toString(), 302);
          } else {
            response = await serveStatic(env, url, method);
          }
        }
      }

      return withHeaders(
        response,
        securityHeaders({ https: url.protocol === 'https:', camera: url.pathname.startsWith('/c/') }),
      );
    } catch (error) {
      const response = errorResponse(error);
      return withHeaders(response, securityHeaders({ https: url.protocol === 'https:' }));
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runCleanup(env)
        .then((summary) => console.log('[photolink] cron concluído:', JSON.stringify(summary)))
        .catch((error) => console.error('[photolink] cron falhou:', error instanceof Error ? error.message : 'unknown')),
    );
  },
};
