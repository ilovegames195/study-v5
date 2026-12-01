// Standalone webblox: /blox/ (host page + engine, cross-origin isolated) and a
// Wisp server at /wisp/ that only reaches Roblox. Run with Bun after
// `bun run fetch:webblox`; to embed in your own server instead, mount
// createBloxHandler (server/blox.ts) the same way.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";

// The page's epoxy client opens TLS to Roblox through this; nothing else is
// reachable, so the server is not an open proxy.
wisp.options.hostname_whitelist = [/(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i];
wisp.options.port_whitelist = [443];
logging.set_level(logging.WARN);

const handleBlox = createBloxHandler({
  host: resolve(import.meta.dir, "webblox"),
  engine: resolve(import.meta.dir, "vendor", "webblox", "engine"),
  epoxy: Bun.resolveSync("@mercuryworkshop/epoxy-transport", import.meta.dir),
});


const OAUTH_BASE = "https://apis.roblox.com/oauth/v1";
const OAUTH_COOKIE = "__Host-webblox_oauth";
const OAUTH_PATH = "/auth/roblox";
const OAUTH_CALLBACK = OAUTH_PATH + "/callback";
const oauthHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
};
function htmlEscape(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}
function oauthPage(title: string, message: string, status = 200): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(title)}</title><style>body{background:#18191c;color:#fff;font:16px system-ui,sans-serif;margin:0;padding:24px}main{max-width:480px;margin:12vh auto;background:#232527;padding:24px;border-radius:12px}p{line-height:1.5}a{color:#a5b8ff}</style><main><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p><p><a href="/blox/">Return to WebBlox</a></p></main></html>`, {status, headers:{...oauthHeaders,"content-type":"text/html; charset=utf-8"}});
}
function oauthRedirect(location: string, cookie?: string): Response {
  const headers = new Headers({...oauthHeaders, location});
  if (cookie) headers.set("set-cookie", cookie);
  return new Response(null,{status:303,headers});
}
function clearOAuthCookie(response: Response): Response {
  response.headers.set("set-cookie", OAUTH_COOKIE+"=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
  return response;
}
async function handleOAuth(url: URL, method: string | undefined, cookies: string): Promise<Response> {
  if (method !== "GET") return oauthPage("Method not allowed","Use the sign-in button.",405);
  const clientId = process.env.ROBLOX_CLIENT_ID;
  const clientSecret = process.env.ROBLOX_CLIENT_SECRET;
  const configured = process.env.ROBLOX_REDIRECT_URI || (process.env.RENDER_EXTERNAL_URL ? new URL(OAUTH_CALLBACK, process.env.RENDER_EXTERNAL_URL).href : "");
  if (!clientId || !clientSecret || !configured) return oauthPage("Roblox sign-in not configured","The site owner must register a Roblox OAuth app and configure the Render environment variables.",503);
  let redirectUri: URL;
  try { redirectUri = new URL(configured); } catch { return oauthPage("Configuration error","Invalid OAuth redirect URL.",503); }
  if (redirectUri.protocol !== "https:" || redirectUri.pathname !== OAUTH_CALLBACK || redirectUri.search || redirectUri.hash || redirectUri.username || redirectUri.password) return oauthPage("Configuration error","Use the exact HTTPS OAuth callback URL.",503);
  if (url.pathname === OAUTH_PATH) {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const target = new URL(OAUTH_BASE+"/authorize");
    target.search = new URLSearchParams({client_id:clientId,redirect_uri:redirectUri.href,response_type:"code",scope:"openid profile",state,code_challenge:challenge,code_challenge_method:"S256"}).toString();
    return oauthRedirect(target.href, OAUTH_COOKIE+"="+state+"."+verifier+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600");
  }
  const stored = cookies.split(";").map(x=>x.trim()).find(x=>x.startsWith(OAUTH_COOKIE+"="))?.slice(OAUTH_COOKIE.length+1) || "";
  const [state,verifier] = stored.split(".");
  const valid = /^[A-Za-z0-9_-]{43}$/;
  const code = url.searchParams.get("code");
  if (!state || !verifier || !valid.test(state) || !valid.test(verifier) || url.searchParams.get("state") !== state) return clearOAuthCookie(oauthPage("Sign-in expired","Start again from WebBlox.",400));
  if (url.searchParams.has("error") || !code) return clearOAuthCookie(oauthPage("Sign-in canceled","No account was connected.",400));
  try {
    const token = await fetch(OAUTH_BASE+"/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"authorization_code",client_id:clientId,client_secret:clientSecret,redirect_uri:redirectUri.href,code,code_verifier:verifier}),redirect:"error",signal:AbortSignal.timeout(15000)});
    if (!token.ok) return clearOAuthCookie(oauthPage("Roblox rejected the authorization","Check the OAuth app settings and try again.",502));
    const data = await token.json() as {access_token?:string};
    if (typeof data.access_token !== "string" || !data.access_token) return clearOAuthCookie(oauthPage("Sign-in failed","Roblox did not return an access token.",502));
    const profile = await fetch(OAUTH_BASE+"/userinfo",{headers:{authorization:"Bearer "+data.access_token},redirect:"error",signal:AbortSignal.timeout(15000)});
    if (!profile.ok) return clearOAuthCookie(oauthPage("Sign-in failed","Roblox did not return your profile.",502));
    const info = await profile.json() as {sub?:string; preferred_username?:string; name?:string};
    if (typeof info.sub !== "string" || !info.sub) return clearOAuthCookie(oauthPage("Sign-in failed","Roblox did not return a valid user ID.",502));
    // Verify identity only. Do not store OAuth tokens or pretend they authorize game joins.
    return clearOAuthCookie(oauthPage("Roblox identity verified","Signed in as "+(info.preferred_username || info.name || info.sub)+". This verifies your account only. Roblox OAuth does not supply a WebBlox gameplay session."));
  } catch {
    return clearOAuthCookie(oauthPage("Sign-in unavailable","Could not complete the request to Roblox. Try again.",502));
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  let response: Response;
  if (url.pathname === OAUTH_PATH || url.pathname === OAUTH_CALLBACK) {
    response = await handleOAuth(url, req.method, req.headers.cookie ?? "");
  } else if (url.pathname === "/" || url.pathname === BLOX_PREFIX.slice(0, -1)) {
    response = new Response(null, { status: 308, headers: { location: `${BLOX_PREFIX}${url.search}` } });
  } else if (url.pathname.startsWith(BLOX_PREFIX)) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    response = await handleBlox(new Request(url, { method: req.method, headers, signal: abort.signal }), url.pathname);
  } else {
    response = new Response("Not found", { status: 404 });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body as never).pipe(res);
  else res.end();
});

server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/wisp/")) wisp.routeRequest(req, socket, head);
  else socket.destroy();
});

server.listen(PORT, HOST, () => console.log(`[webblox] http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}/blox/`));
