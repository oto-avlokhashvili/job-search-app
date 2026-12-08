/**
 * The Cloudflare Workers version of server.ts (which stays the Node/Express server for Railway).
 * Built with `npm run build:cf` and deployed with `npm run deploy:cf` (wrangler.jsonc).
 *
 * Same jobs as server.ts: the /api proxy to the backend (with the visitor's IP and the shared secret),
 * the /api rate limits, the deep-pagination barrier, the legacy redirects, the 410 company pages,
 * the sitemap, then Angular's server render. Static files never reach this code: Workers serve
 * them straight from the build's browser folder (wrangler.jsonc "assets").
 * Compression and the Cloudflare IP checks aren't needed here: Cloudflare does both.
 */
import { AngularAppEngine, createRequestHandler } from '@angular/ssr';
import { API_TARGET } from './environments/api-target';
import { PROXY_SHARED_SECRET } from './environments/server-secrets';
import { extractJobIdFromSlug } from './app/Core/Utils/slug-generator';
import { findCityLanding, getLandingPage, landingSearchParams, type LandingPage } from './app/Core/Utils/landing-pages';

const SITE_URL = 'https://jobup.ge';

/** Workers' rate limiting binding (wrangler.jsonc "ratelimits"): counts per key, per Cloudflare location */
interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
interface Env {
  API_LIMITER?: RateLimiter;
  JOB_LIMITER?: RateLimiter;
}
/** Set by the Worker's fetch below on each request (the same for every request of one Worker) */
let bindings: Env = {};

const angularApp = new AngularAppEngine();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const redirect = (url: URL, path: string, keepQuery = true) =>
  Response.redirect(new URL(path + (keepQuery ? url.search : ''), url.origin).toString(), 301);

/** The visitor's IP, as Cloudflare saw it (it can't be spoofed by the visitor) */
const clientIp = (request: Request) => request.headers.get('cf-connecting-ip') ?? '';

// ── /api: rate limits, the pagination barrier, then the backend ──
async function handleApi(request: Request, url: URL): Promise<Response> {
  const ip = clientIp(request) || 'unknown';
  const tooMany = (message: string) => json(429, { message, code: 'RATE_LIMIT_EXCEEDED' });

  if (bindings.API_LIMITER && !(await bindings.API_LIMITER.limit({ key: ip })).success) {
    return tooMany('Too many requests, please slow down.');
  }
  const isJobApi = url.pathname === '/api/job' || url.pathname.startsWith('/api/job/');
  if (isJobApi && bindings.JOB_LIMITER && !(await bindings.JOB_LIMITER.limit({ key: ip })).success) {
    return tooMany('Too many job requests, please slow down.');
  }

  // Deep pagination needs an account (a scraping barrier)
  const page = parseInt(url.searchParams.get('page') ?? '', 10);
  const auth = request.headers.get('authorization');
  if (isJobApi && !isNaN(page) && page > 5 && (!auth || !auth.startsWith('Bearer '))) {
    return json(401, { message: 'Authorization required for accessing pages beyond page 5.', code: 'AUTH_REQUIRED' });
  }

  // Same-origin /api/* goes to the real backend, so the browser never needs its address
  const target = API_TARGET + url.pathname.slice('/api'.length) + url.search;
  const proxied = new Request(target, request);
  // Never relay a client-sent identity; the visitor's own IP for the API's per-IP limits
  proxied.headers.delete('x-client-ip');
  proxied.headers.delete('x-proxy-key');
  if (PROXY_SHARED_SECRET && clientIp(request)) {
    proxied.headers.set('X-Proxy-Key', PROXY_SHARED_SECRET);
    proxied.headers.set('X-Client-IP', clientIp(request));
  }
  return fetch(proxied, { redirect: 'manual' });
}

/** The home search filtered the way a keyword search was: /home?location=თბილისი&search=IT */
const homeSearchUrl = (page: LandingPage) => '/home?' + new URLSearchParams(landingSearchParams(page)).toString();

/** A vacancy's old page: the search in its city, or plain home when the city isn't known or the job is gone */
async function vacancyRedirect(url: URL, slug: string): Promise<Response> {
  const landing = getLandingPage(slug);
  if (landing) return redirect(url, homeSearchUrl(landing), false);

  let target = '/home';
  const id = extractJobIdFromSlug(slug);
  if (id && /^\d+$/.test(id)) {
    try {
      const response = await fetch(`${API_TARGET}/job/${id}`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const city = findCityLanding(((await response.json()) as { location?: string })?.location);
        if (city) target = homeSearchUrl(city);
      }
    } catch {
      // Backend slow or down: the search is still a fine place to land
    }
  }
  return redirect(url, target, false);
}

const GONE_HTML =
  '<!doctype html><html lang="ka"><head><meta charset="utf-8"><meta name="robots" content="noindex">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>გვერდი აღარ არსებობს | Job Up</title></head>' +
  '<body style="font-family:Arial,sans-serif;text-align:center;padding:64px 16px;color:#1f2937">' +
  '<h1 style="font-size:22px">ეს გვერდი აღარ არსებობს</h1>' +
  '<p><a href="/home" style="color:#0e6094">მოძებნე ვაკანსიები Job Up-ზე →</a></p></body></html>';

/** The site's own pages (never single vacancies, companies or the old keyword addresses: they redirect) */
function sitemap(): Response {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    `<url><loc>${SITE_URL}/home</loc><lastmod>${today}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`,
    `<url><loc>${SITE_URL}/employers</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>`,
    `<url><loc>${SITE_URL}/about</loc><changefreq>monthly</changefreq><priority>0.4</priority></url>`,
    `<url><loc>${SITE_URL}/contact</loc><changefreq>yearly</changefreq><priority>0.3</priority></url>`,
    `<url><loc>${SITE_URL}/privacy</loc><changefreq>yearly</changefreq><priority>0.2</priority></url>`,
    `<url><loc>${SITE_URL}/terms</loc><changefreq>yearly</changefreq><priority>0.2</priority></url>`,
  ];
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml', 'Cache-Control': 'public, max-age=3600' },
  });
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/api' || path.startsWith('/api/')) return handleApi(request, url);

  // Permanent redirects for legacy URLs, so search engines consolidate ranking onto one address
  if (path === '/' || path === '/vacancies' || path === '/home/vacancies') return redirect(url, '/home');
  if (path === '/privacy-policy') return redirect(url, '/privacy', false);
  if (path === '/terms-and-conditions') return redirect(url, '/terms', false);

  const oldVacancy = path.match(/^\/home\/vacancies\/([^/]+)$/);
  if (oldVacancy) return redirect(url, `/vacancies/${oldVacancy[1]}`);

  const vacancy = path.match(/^\/vacancies\/([^/]+)$/);
  if (vacancy) return vacancyRedirect(url, decodeURIComponent(vacancy[1]));

  // Company pages are gone for good; 410 tells search engines to drop them quickly
  if (/^\/companies\/[^/]+$/.test(path)) {
    return new Response(GONE_HTML, {
      status: 410,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' },
    });
  }

  if (path === '/sitemap.xml') return sitemap();

  // Angular falls back to an empty client-side page when it sees X-Forwarded-* headers it doesn't
  // trust; on Workers the URL is already the real one, so they're dropped instead
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith('x-forwarded-')) headers.delete(name);
  }
  const response = await angularApp.handle(new Request(request, { headers }));
  return response ?? new Response('Not found', { status: 404 });
}

/** The request handler used by the Angular CLI (dev server and build) */
export const reqHandler = createRequestHandler(handle);

/** The Worker: Cloudflare passes the bindings (the rate limiters) along with each request */
export default {
  fetch(request: Request, env: Env) {
    bindings = env;
    return reqHandler(request);
  },
};
