import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isCustomerMode } from "@/lib/customer-mode";

export function middleware(request: NextRequest) {
  const host = request.headers.get("host") ?? "";
  if (!isCustomerMode(host)) return NextResponse.next();

  // Customer hosts (brovobites.com, dev.brovobites.com) are ALWAYS the customer
  // website — also when installed to a phone / desktop home screen. No staff
  // screen (POS, admin, login, activity) may ever open there.
  const { pathname } = request.nextUrl;
  if (
    pathname.startsWith("/admin") ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/pos") ||
    pathname.startsWith("/activity") ||
    pathname.startsWith("/api/admin")
  ) {
    return NextResponse.redirect(new URL("/", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/admin/:path*", "/login/:path*", "/pos/:path*", "/activity/:path*", "/api/admin/:path*"],
};
