import NextAuth from "next-auth";
import { authConfig } from "./auth.config";
import { NextResponse } from "next/server";
import { hasLedgerCronSecret, LEDGER_OUTBOX_PATH } from "./lib/auth/ledger-cron";

// ---------------------------------------------------------------------------
// In-process IP rate limiter (edge-compatible)
// Applied to the credentials login endpoint to slow brute-force attempts.
// ---------------------------------------------------------------------------
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

const RATE_LIMITS: Record<string, { max: number; windowMs: number }> = {
  "/api/auth/callback/credentials": { max: 10, windowMs: 60_000 },
};

function checkRateLimit(ip: string, path: string): boolean {
  const limit = Object.entries(RATE_LIMITS).find(([prefix]) => path.startsWith(prefix));
  if (!limit) return true;

  const [, { max, windowMs }] = limit;
  const key   = `${ip}:${path}`;
  const now   = Date.now();
  const entry = rateLimitMap.get(key);

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count++;
  return entry.count <= max;
}

const { auth } = NextAuth(authConfig);

export default auth((req) => {
  const { nextUrl } = req;
  if (req.method === "POST" && nextUrl.pathname === LEDGER_OUTBOX_PATH && hasLedgerCronSecret(req.headers)) {
    return NextResponse.next();
  }
  const session = req.auth;
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";

  // Rate limit login endpoint
  if (!checkRateLimit(ip, nextUrl.pathname)) {
    return new NextResponse(
      JSON.stringify({ error: "Too many requests. Please wait before trying again." }),
      { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
    );
  }

  const PUBLIC_PATHS = ["/login", "/forgot-password", "/reset-password", "/api/auth"];
  const isPublic = PUBLIC_PATHS.some((p) => nextUrl.pathname.startsWith(p));

  if (!session && !isPublic) {
    return NextResponse.redirect(new URL("/login", nextUrl));
  }

  const { pathname } = nextUrl;
  const isAuthApi = pathname === "/api/auth" || pathname.startsWith("/api/auth/");
  const isSessionApi = ["/api/auth/session", "/api/auth/csrf", "/api/auth/signout"].includes(pathname);
  const isPasswordChange = pathname === "/change-password" || pathname === "/api/auth/change-password";
  const deny = (page: string, error: string) =>
    pathname === "/api" || pathname.startsWith("/api/")
      ? NextResponse.json({ error }, { status: 403 })
      : NextResponse.redirect(new URL(page, nextUrl));

  if (session?.user) {
    const { mfaEnabled, mfaVerified, mustChangePassword } = session.user;
    const mfaOptional = process.env.NODE_ENV === "development" && process.env.BACKOFFICE_MFA_OPTIONAL === "true";

    if (mfaEnabled && !mfaVerified) {
      if (pathname !== "/verify-mfa" && !isSessionApi) {
        return deny("/verify-mfa", "Verify two-factor authentication before continuing.");
      }
    } else if (!mfaEnabled && !mfaOptional) {
      if (pathname !== "/setup-mfa" && !isAuthApi && !(mustChangePassword && isPasswordChange)) {
        return deny("/setup-mfa", "Set up two-factor authentication before continuing.");
      }
    } else if (mustChangePassword && !isPasswordChange && !isSessionApi) {
      return deny("/change-password", "Change your password before continuing.");
    }

    if (pathname === "/login") {
      return NextResponse.redirect(new URL("/dashboard", nextUrl));
    }
  }

  return NextResponse.next();
});

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
