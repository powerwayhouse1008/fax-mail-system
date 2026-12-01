export { auth as middleware } from "./auth";

// The auth middleware has no `authorized` callback, so it only decodes the
// session. Skip it for the desktop agent's polling endpoint and static assets
// to avoid an extra invocation + JWT decode on every request.
export const config = {
  matcher: ["/((?!api/desktop-fax|_next/static|_next/image|favicon.ico|pdf.worker.min.mjs|.*\.(?:png|jpg|jpeg|gif|svg|ico|webp|css|js|map)$).*)"],
};
