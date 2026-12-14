import type { Env } from '../types';

export interface RouteContext {
  req: Request;
  env: Env;
  url: URL;
  params: Record<string, string>;
}

export type RouteHandler<C extends RouteContext = RouteContext> = (ctx: C) => Promise<Response>;

export interface RouteDefinition<C extends RouteContext = RouteContext> {
  method: string;
  path: string;
  handler: RouteHandler<C>;
}

/** Casa um padrão como /api/admin/links/:id com o pathname. */
export function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const p = patternParts[i] as string;
    const s = pathParts[i] as string;
    if (p.startsWith(':')) {
      try {
        params[p.slice(1)] = decodeURIComponent(s);
      } catch {
        return null;
      }
    } else if (p !== s) {
      return null;
    }
  }
  return params;
}

export function findRoute<C extends RouteContext>(
  routes: RouteDefinition<C>[],
  method: string,
  pathname: string,
): { route: RouteDefinition<C>; params: Record<string, string> } | { methodMismatch: true } | null {
  let matchedPath = false;
  for (const route of routes) {
    const params = matchPath(route.path, pathname);
    if (!params) continue;
    matchedPath = true;
    if (route.method === method) return { route, params };
  }
  return matchedPath ? { methodMismatch: true } : null;
}
