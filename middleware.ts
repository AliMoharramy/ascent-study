import { NextResponse, type NextRequest } from "next/server";

/**
 * Edge gate: pages without a session cookie go to /login. Real verification happens server-side
 * (SQLite isn't available on the edge); API routes answer 401 themselves.
 * Also issues a per-request nonce CSP (#110, NFR-05): Next.js applies the nonce to its own inline
 * hydration scripts automatically; no third-party script/style/font origins are allowed.
 */
const PUBLIC = ["/login", "/setup", "/healthz", "/offline", "/api/auth/login", "/api/setup"];

function csp(nonce: string): string {
  const dev = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    // browser push services (web push subscription, #109)
    "connect-src 'self' https://fcm.googleapis.com https://*.push.services.mozilla.com https://updates.push.services.mozilla.com https://web.push.apple.com",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function qaRequestTarget(actualUrl: URL, claimedTarget: string | null): string | null {
  if (!claimedTarget) return `${actualUrl.pathname}${actualUrl.search}`;
  if (!claimedTarget.startsWith("/") || claimedTarget.startsWith("//") || claimedTarget.includes("#")) return null;
  const target = new URL(claimedTarget, actualUrl.origin);
  if (target.origin !== actualUrl.origin || target.pathname !== actualUrl.pathname) return null;
  if (target.search === actualUrl.search) return `${target.pathname}${target.search}`;

  const targetParams = [...target.searchParams.entries()];
  const actualParams = [...actualUrl.searchParams.entries()];
  const rscParams = targetParams.filter(([name]) => name === "_rsc");
  const remainingTargetParams = targetParams.filter(([name]) => name !== "_rsc");
  if (actualUrl.search !== "" && rscParams.length !== 1) return null;
  if (rscParams.length !== 1 || JSON.stringify(remainingTargetParams) !== JSON.stringify(actualParams)) return null;
  return `${target.pathname}${target.search}`;
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const incomingUrl = new URL(req.url);
  const qaMarked = [...req.headers.keys()].some((name) => name.toLowerCase().startsWith("x-ascent-qa-"));
  const qaConfigured = process.env.QA_ISOLATION_ENABLED === "true" && process.env.NODE_ENV === "development";
  if (qaMarked && !qaConfigured) {
    return new NextResponse("QA-marked requests are not accepted by this application instance.", {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  }
  if (pathname.startsWith("/api/")) return NextResponse.next();

  const nonce = btoa(crypto.randomUUID());
  const policy = csp(nonce);
  const h = new Headers(req.headers);
  const requestTarget = qaMarked
    ? qaRequestTarget(incomingUrl, req.headers.get("x-ascent-request-target"))
    : `${incomingUrl.pathname}${incomingUrl.search}`;
  if (qaMarked && requestTarget === null) {
    return new NextResponse("QA request target does not match this route.", {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  }
  h.set("x-nonce", nonce);
  h.set("Content-Security-Policy", policy);
  h.set("x-pathname", pathname);
  h.set("x-search", req.nextUrl.search);
  h.set("x-ascent-request-target", requestTarget ?? `${incomingUrl.pathname}${incomingUrl.search}`);
  h.set("x-ascent-request-method", req.method);

  if (!PUBLIC.some((p) => pathname === p || pathname.startsWith(`${p}/`)) && !req.cookies.get("ascent_session")) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = pathname !== "/" ? `?next=${encodeURIComponent(pathname)}` : "";
    const redirect = NextResponse.redirect(url);
    redirect.headers.set("Content-Security-Policy", policy);
    return redirect;
  }
  const res = NextResponse.next({ request: { headers: h } });
  res.headers.set("Content-Security-Policy", policy);
  return res;
}

export const config = { matcher: ["/((?!_next/|favicon|icons/|art/|fonts/|sw\\.js|manifest\\.webmanifest).*)"] };
