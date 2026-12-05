/**
 * Front door for the benchmark runner.
 *
 *   /store ...    the run store (an R2 bucket): list, read and write objects. Used by the container to
 *                 save its work and by `scripts/remote.py` to download a finished run.
 *   /runner/...   forwarded to the container, which starts and reports on benchmark jobs.
 *
 * Every request needs `Authorization: Bearer <CONTROL_TOKEN>`. Nothing is ever deleted from the store here.
 */
import { Container, getContainer } from "@cloudflare/containers";

interface Env {
	RUNNER: DurableObjectNamespace<Runner>;
	BUCKET: R2Bucket;
	CONTROL_TOKEN: string;
	SUPERMEMORY_API_KEY?: string;
	OPENAI_API_KEY?: string;
	OPENROUTER_API_KEY?: string;
	ANTHROPIC_API_KEY?: string;
	/** Local `wrangler dev` only: how the container reaches this Worker (for example http://host.docker.internal:8799). */
	LOCAL_STORE_URL?: string;
}

const PASSED_TO_CONTAINER = ["SUPERMEMORY_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY"] as const;
const STATE_KEY = "runs/_state/runs.json";
const ORIGIN_KEY = "state/origin";

export class Runner extends Container<Env> {
	defaultPort = 8080;
	// The container stops this long after the last request to it. While a run is active the cron trigger
	// sends a request every minute, so this only takes effect once nothing is running.
	sleepAfter = "20m";
	enableInternet = true;

	constructor(ctx: DurableObjectState<{}>, env: Env) {
		super(ctx, env);
		const vars: Record<string, string> = { STORE_TOKEN: env.CONTROL_TOKEN };
		for (const name of PASSED_TO_CONTAINER) {
			const value = env[name];
			if (value) vars[name] = value;
		}
		if (env.LOCAL_STORE_URL) vars.STORE_URL = env.LOCAL_STORE_URL;
		this.envVars = vars;
	}
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body, null, 1), { status, headers: { "content-type": "application/json" } });
}

async function authorized(request: Request, env: Env): Promise<boolean> {
	const given = request.headers.get("authorization") ?? "";
	if (!env.CONTROL_TOKEN) return false;
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(given)),
		crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${env.CONTROL_TOKEN}`)),
	]);
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
	return diff === 0;
}

function validKey(key: string): boolean {
	return (key.startsWith("runs/") || key.startsWith("state/")) && !key.includes("..") && key.length <= 900;
}

let rememberedOrigin: string | undefined;

async function rememberOrigin(env: Env, origin: string): Promise<void> {
	if (rememberedOrigin === origin) return;
	await env.BUCKET.put(ORIGIN_KEY, origin);
	rememberedOrigin = origin;
}

async function store(request: Request, env: Env, url: URL): Promise<Response> {
	if (url.pathname === "/store") {
		if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
		const prefix = url.searchParams.get("prefix") ?? "runs/";
		if (!validKey(prefix)) return json({ error: "prefix must start with runs/ or state/" }, 400);
		const page = await env.BUCKET.list({ prefix, cursor: url.searchParams.get("cursor") ?? undefined, limit: 1000 });
		return json({
			objects: page.objects.map((o) => ({ key: o.key, size: o.size })),
			cursor: page.truncated ? page.cursor : null,
		});
	}
	const key = decodeURIComponent(url.pathname.slice("/store/".length));
	if (!validKey(key)) return json({ error: "key must start with runs/ or state/" }, 400);
	if (request.method === "PUT") {
		const object = await env.BUCKET.put(key, request.body);
		return json({ key, size: object?.size ?? null });
	}
	if (request.method === "GET") {
		const object = await env.BUCKET.get(key);
		if (!object) return json({ error: "not found" }, 404);
		return new Response(object.body, { headers: { "content-type": "application/octet-stream", "content-length": String(object.size) } });
	}
	return json({ error: "method not allowed" }, 405);
}

function toRunner(env: Env, origin: string, path: string, init?: RequestInit): Promise<Response> {
	const headers = new Headers(init?.headers);
	headers.set("x-store-origin", origin);
	return getContainer(env.RUNNER, "main").fetch(new Request(`http://runner${path}`, { ...init, headers }));
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401);
		await rememberOrigin(env, url.origin);
		if (url.pathname === "/store" || url.pathname.startsWith("/store/")) return store(request, env, url);
		if (url.pathname.startsWith("/runner/")) {
			const path = url.pathname.slice("/runner".length) + url.search;
			const hasBody = request.method !== "GET" && request.method !== "HEAD";
			return toRunner(env, url.origin, path, {
				method: request.method,
				headers: { "content-type": request.headers.get("content-type") ?? "application/json" },
				body: hasBody ? await request.arrayBuffer() : undefined,
			});
		}
		return json({ service: "smevals runner", routes: ["/runner/health", "/runner/runs", "/store?prefix=runs/"] });
	},

	// Keeps the container alive while a run is in progress, and brings it back if the platform restarted it.
	async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		const state = await env.BUCKET.get(STATE_KEY);
		if (!state) return;
		const runs = ((await state.json()) as { runs?: Record<string, { status: string }> }).runs ?? {};
		const active = Object.values(runs).some((r) => r.status === "running" || r.status === "retrying");
		if (!active) return;
		const origin = await (await env.BUCKET.get(ORIGIN_KEY))?.text();
		if (!origin) return;
		ctx.waitUntil(toRunner(env, origin, "/health").then((r) => r.arrayBuffer()));
	},
} satisfies ExportedHandler<Env>;
