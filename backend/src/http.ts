import { ATTEMPT_SECONDS } from "./auth";
import { errorKind, log } from "./log";
import {
	type Call,
	type CookieChange,
	type CookieName,
	type Page,
	type Pages,
	Refused,
	type Reply,
	type Rpc,
	type RpcTable,
} from "./rpc";
import type { Session } from "./session";

const PROTO = "application/proto";
/** The session cookie lives for the browser's cap on cookie lifetime; the session row decides when the session ends.
 * The sign-in cookie must arrive with the provider's redirect, a cross-site navigation, so it is Lax, and it lives as long as the attempt. */
const COOKIES: Record<
	CookieName,
	{ name: string; sameSite: "Strict" | "Lax"; maxAgeSeconds: number }
> = {
	session: {
		name: "session",
		sameSite: "Strict",
		maxAgeSeconds: 34_560_000,
	},
	signIn: {
		name: "sign-in",
		sameSite: "Lax",
		maxAgeSeconds: ATTEMPT_SECONDS,
	},
};

/** The scheme of the Backend's public origin. */
export type Scheme = "https" | "http";

/** Cookies are `__Host-` and Secure on https. Plain http is local development only, where Safari drops every
 * Secure cookie, so there they are not Secure. Browsers share localhost cookies across ports, so the http
 * prefix keeps these names from colliding with other projects on localhost. */
const SCHEMES: Record<Scheme, { prefix: string; secure: string }> = {
	https: { prefix: "__Host-", secure: " Secure;" },
	http: { prefix: "everymail-", secure: "" },
};

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);

/** The scheme of `PUBLIC_ORIGIN`. Http is refused unless the host is loopback, so a public origin never loses Secure. */
export function schemeOf(origin: URL): Scheme {
	if (origin.protocol === "https:") return "https";
	if (origin.protocol === "http:" && LOOPBACK.has(origin.hostname))
		return "http";
	throw new Error(
		`PUBLIC_ORIGIN ${origin.origin} must be https, or http on localhost`,
	);
}

const cookieName = (scheme: Scheme, name: CookieName) =>
	SCHEMES[scheme].prefix + COOKIES[name].name;

export type Resolve = (token: string) => Promise<Session | undefined>;

const status = (code: number, headers?: HeadersInit) =>
	new Response(null, { status: code, headers });

const readCookie = (req: Request, scheme: Scheme, name: CookieName) => {
	const full = cookieName(scheme, name);
	return (
		req.headers
			.get("cookie")
			// The separator browsers send. A looser split would read a cookie whose name only looks like ours
			?.split("; ")
			.find((pair) => pair.startsWith(`${full}=`))
			?.slice(full.length + 1) || undefined
	);
};

/** The bearer token of a native client, or else the session cookie of the web app. */
const credential = (req: Request, scheme: Scheme) =>
	req.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1] ??
	readCookie(req, scheme, "session");

function cookieHeader(scheme: Scheme, change: CookieChange) {
	const { sameSite, maxAgeSeconds } = COOKIES[change.name];
	const [value, maxAge] =
		change.kind === "set" ? [change.token, maxAgeSeconds] : ["", 0];
	return `${cookieName(scheme, change.name)}=${value}; Path=/; HttpOnly;${SCHEMES[scheme].secure} SameSite=${sameSite}; Max-Age=${maxAge}`;
}

const setCookies = (
	headers: Headers,
	scheme: Scheme,
	changes: CookieChange[] = [],
) => {
	for (const change of changes)
		headers.append("Set-Cookie", cookieHeader(scheme, change));
};

/** The call to run, or undefined when a user method has no live session. */
async function authorize(
	rpc: Rpc,
	req: Request,
	resolve: Resolve,
	scheme: Scheme,
): Promise<Call | undefined> {
	if (rpc.access === "public") return rpc.decode;
	const token = credential(req, scheme);
	const session = token === undefined ? undefined : await resolve(token);
	if (!session) return undefined;
	return (body) => {
		const run = rpc.decode(body);
		return () => run(session);
	};
}

const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The callback URL carries the sign-in code: nothing may cache it or pass it on as a referrer. */
function render(page: Page, scheme: Scheme): Response {
	const headers = new Headers({
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
	});
	if (page.kind === "text") {
		headers.set("Content-Type", "text/plain; charset=utf-8");
		return new Response(page.text, { status: page.status, headers });
	}
	if (page.kind === "post") {
		// The one page with markup: a form that sends itself on, and may go nowhere else
		headers.set("Content-Type", "text/html; charset=utf-8");
		// The form's Origin is how the app's listener tells this page from any other. Under no-referrer
		// (and under strict-origin, https to http) a browser sends `Origin: null`; `origin` sends the
		// origin alone, so the callback's code still reaches no Referer
		headers.set("Referrer-Policy", "origin");
		headers.set(
			"Content-Security-Policy",
			`default-src 'none'; script-src 'unsafe-inline'; form-action ${page.to}`,
		);
		const inputs = Object.entries(page.fields)
			.map(
				([name, value]) =>
					`<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
			)
			.join("");
		return new Response(
			`<!doctype html><meta charset="utf-8"><title>EveryMail</title><form method="post" action="${escapeHtml(page.to)}">${inputs}<button>${escapeHtml(page.label)}</button></form><script>document.forms[0].submit()</script>`,
			{ headers },
		);
	}
	headers.set("Location", page.to);
	setCookies(headers, scheme, page.cookies);
	return new Response(null, { status: 303, headers });
}

export function handleRequest(
	table: RpcTable,
	pages: Pages,
	resolve: Resolve,
	scheme: Scheme,
) {
	return async (req: Request): Promise<Response> => {
		const url = new URL(req.url);
		const page = pages.get(url.pathname);
		if (page) {
			if (req.method !== "GET") return status(405, { Allow: "GET" });
			try {
				return render(
					await page(url.searchParams, (name) => readCookie(req, scheme, name)),
					scheme,
				);
			} catch (error) {
				log("page_failed", { error: errorKind(error) });
				return status(500);
			}
		}

		const rpc = table.get(url.pathname);
		if (!rpc) return status(404);
		if (req.method !== "POST") return status(405, { Allow: "POST" });
		if (req.headers.get("content-type") !== PROTO) return status(415);

		let decode: Call | undefined;
		try {
			decode = await authorize(rpc, req, resolve, scheme);
		} catch (error) {
			log("rpc_failed", { stage: "authorize", error: errorKind(error) });
			return status(500);
		}
		if (!decode) return status(401);

		let call: () => Promise<Reply>;
		try {
			call = decode(new Uint8Array(await req.arrayBuffer()));
		} catch {
			return status(400);
		}
		try {
			const reply = await call();
			const headers = new Headers({ "Content-Type": PROTO });
			setCookies(headers, scheme, reply.cookies);
			return new Response(reply.body.slice(), { headers });
		} catch (error) {
			if (error instanceof Refused) return status(error.status);
			log("rpc_failed", { stage: "call", error: errorKind(error) });
			return status(500);
		}
	};
}

export function serve(
	table: RpcTable,
	pages: Pages,
	resolve: Resolve,
	scheme: Scheme,
	port: number,
) {
	return Bun.serve({
		port,
		// No call carries more than a few kilobytes yet; public calls must not be made to read megabytes
		maxRequestBodySize: 1_048_576,
		fetch: handleRequest(table, pages, resolve, scheme),
	});
}
