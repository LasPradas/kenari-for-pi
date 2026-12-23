/**
 * Kenari.id extension for pi.
 *
 * 1. Provider "kenari": every chat model in the Kenari gateway catalog, called through
 *    Kenari's OpenAI Chat Completions endpoint (https://kenari.id/v1).
 *    Auth: KENARI_API_KEY (a kn-... key). Base URL override: KENARI_BASE_URL.
 *    Only models covered by the account's active plan/coupon are listed (see fetchAllowedModels).
 * 2. Tools wrapping the `kenari` CLI:
 *      kenari_tools  -> `kenari tools [query] --json`       (list Connect tools)
 *      kenari_tool   -> `kenari tool <name> --args <json> --json` (run one)
 * 3. Command /kenari <whoami|status|models|doctor|tools|harnesses> for the account and setup.
 *
 * Purchases (topup, plan buy, pack buy) are deliberately not exposed: Kenari requires an
 * interactive TTY and a typed "yes" for them, and an agent should not spend balance.
 */

import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	formatSize,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const PROVIDER = "kenari";
const BASE_URL = (process.env.KENARI_BASE_URL || "https://kenari.id").replace(/\/+$/, "");
const KENARI_BIN = process.env.KENARI_BIN || "kenari";
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

// Kenari prices are micro-Rupiah per 1M tokens; pi's cost fields are per 1M tokens in USD.
// Set KENARI_IDR_PER_USD (e.g. 16500) to have pi's cost display convert; otherwise costs show 0
// and Kenari's own billing (`kenari whoami`, dashboard) is the source of truth.
const IDR_PER_USD = Number(process.env.KENARI_IDR_PER_USD) || 0;

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

interface KenariModel {
	id: string;
	name?: string;
	aliases?: string[];
	endpoints?: string[];
	protocols?: string[];
	context_length?: number;
	max_output_tokens?: number;
	modalities?: { input?: string[]; output?: string[] };
	pricing?: { input?: number | null; output?: number | null; cache_read?: number | null; cache_write?: number | null };
	reasoning?: boolean;
	supported_reasoning_levels?: string[];
	tool_call?: boolean;
	sunset_at?: string | null;
}

function hasApiKey(): boolean {
	return !!process.env.KENARI_API_KEY?.trim();
}

const FALLBACK_MODELS: KenariModel[] = [
	{ id: "glm-4-7-flash:free", name: "GLM 4.7 Flash (Free)", context_length: 128000, tool_call: true },
];

function usd(microIdr: number | null | undefined): number {
	if (!IDR_PER_USD || !microIdr) return 0;
	return microIdr / 1_000_000 / IDR_PER_USD;
}

function toPiModel(m: KenariModel) {
	const levels = new Set(m.supported_reasoning_levels ?? []);
	const thinkingLevelMap: Record<string, string | null> = {};
	if (m.reasoning) for (const l of LEVELS) thinkingLevelMap[l] = levels.has(l) ? l : null;
	const contextWindow = m.context_length || 128000;
	return {
		id: m.id,
		name: m.name || m.id,
		input: (m.modalities?.input?.includes("image") ? ["text", "image"] : ["text"]) as ("text" | "image")[],
		reasoning: !!m.reasoning,
		...(m.reasoning ? { thinkingLevelMap } : {}),
		contextWindow,
		maxTokens: m.max_output_tokens || Math.min(65536, contextWindow),
		cost: {
			input: usd(m.pricing?.input),
			output: usd(m.pricing?.output),
			cacheRead: usd(m.pricing?.cache_read),
			cacheWrite: usd(m.pricing?.cache_write),
		},
	};
}

async function fetchCatalog(signal?: AbortSignal): Promise<KenariModel[]> {
	// GET /v1/models is public (no key needed).
	const res = await fetch(`${BASE_URL}/v1/models`, {
		signal: signal ?? AbortSignal.timeout(8000),
		headers: { Accept: "application/json" },
	});
	if (!res.ok) throw new Error(`Kenari /v1/models returned ${res.status}`);
	const body = (await res.json()) as { data?: KenariModel[] };
	const usable = (body.data ?? []).filter(
		(m) =>
			(m.endpoints ?? ["chat"]).includes("chat") &&
			(m.protocols ?? ["openai-chat"]).includes("openai-chat") &&
			m.tool_call !== false && // pi is an agent harness: models must call tools
			!(m.sunset_at && Date.parse(m.sunset_at) < Date.now()),
	);
	const allowed = await fetchAllowedModels(signal);
	if (!allowed) return usable;
	return usable.filter((m) => allowed.has(m.id) || (m.aliases ?? []).some((a) => allowed.has(a)));
}

// ---------------------------------------------------------------------------
// Allowed models: only what the key may use without spending balance
// ---------------------------------------------------------------------------
//
// KENARI_MODELS="a,b,c"  explicit allowlist (wins over everything else)
// KENARI_PLAN_ONLY=0     show the whole catalog (old behaviour)
// otherwise              models covered by the account's active plan + coupon,
//                        read from GET /v1/account/quota and GET /api/plans.
// Returns null when no filter applies (no key, no plan, restricted key, offline).

const PLAN_ONLY = !["0", "false", "no", "off"].includes((process.env.KENARI_PLAN_ONLY || "").toLowerCase());
let allowedNote = "";

async function fetchAllowedModels(signal?: AbortSignal): Promise<Set<string> | null> {
	const explicit = (process.env.KENARI_MODELS || "")
		.split(/[\s,]+/)
		.map((s) => s.trim())
		.filter(Boolean);
	if (explicit.length) {
		allowedNote = `KENARI_MODELS (${explicit.length})`;
		return new Set(explicit);
	}
	const key = process.env.KENARI_API_KEY;
	if (!PLAN_ONLY || !key) {
		allowedNote = PLAN_ONLY ? "no KENARI_API_KEY: full catalog" : "KENARI_PLAN_ONLY=0: full catalog";
		return null;
	}
	try {
		const q = await fetch(`${BASE_URL}/v1/account/quota`, {
			signal: signal ?? AbortSignal.timeout(8000),
			headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
		});
		if (!q.ok) {
			allowedNote = `quota lookup failed (${q.status}): full catalog`;
			return null;
		}
		const quota = (await q.json()) as {
			plan?: { name?: string } | null;
			coupon?: { scope_models?: string[] } | null;
		};
		const allowed = new Set<string>(quota.coupon?.scope_models ?? []);
		const planName = quota.plan?.name;
		if (planName) {
			const r = await fetch(`${BASE_URL}/api/plans`, {
				signal: signal ?? AbortSignal.timeout(8000),
				headers: { Accept: "application/json" },
			});
			if (r.ok) {
				const raw = (await r.json()) as unknown;
				const plans = (Array.isArray(raw) ? raw : ((raw as any)?.plans ?? [])) as {
					name?: string;
					scope_models?: string[];
				}[];
				const plan = plans.find((p) => p.name?.toLowerCase() === planName.toLowerCase());
				for (const id of plan?.scope_models ?? []) allowed.add(id);
			}
		}
		if (allowed.size === 0) {
			allowedNote = "no active plan or coupon: full catalog";
			return null;
		}
		allowedNote = `${planName ?? "coupon"} plan (${allowed.size} covered)`;
		return allowed;
	} catch {
		allowedNote = "plan lookup failed: full catalog";
		return null;
	}
}

// ---------------------------------------------------------------------------
// CLI helper
// ---------------------------------------------------------------------------

interface CliResult {
	stdout: string;
	stderr: string;
	code: number;
}

const EXIT_HINTS: Record<number, string> = {
	2: "invalid argument or unknown tool (see kenari_tools)",
	3: "Kenari API key missing or invalid: run `kenari login` or set KENARI_API_KEY",
	4: "insufficient Kenari balance or spend cap reached",
};

function runKenari(args: string[], opts: { cwd?: string; signal?: AbortSignal; timeout?: number } = {}): Promise<CliResult> {
	return new Promise((resolve, reject) => {
		execFile(
			KENARI_BIN,
			args,
			{
				cwd: opts.cwd,
				signal: opts.signal,
				timeout: opts.timeout ?? 120_000,
				maxBuffer: 64 * 1024 * 1024,
				env: { ...process.env, NO_COLOR: "1" },
			},
			(err, stdout, stderr) => {
				if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
					reject(
						new Error(
							"kenari CLI not found. Install: curl --proto '=https' --tlsv1.2 -LsSf https://kenari.id/install.sh | sh  (or set KENARI_BIN)",
						),
					);
					return;
				}
				const code = err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0;
				resolve({ stdout: String(stdout), stderr: String(stderr), code });
			},
		);
	});
}

async function cliOrThrow(args: string[], opts: Parameters<typeof runKenari>[1] = {}): Promise<string> {
	const r = await runKenari(args, opts);
	if (r.code !== 0) {
		const hint = EXIT_HINTS[r.code] ? ` (${EXIT_HINTS[r.code]})` : "";
		throw new Error(`kenari ${args[0]} exited ${r.code}${hint}\n${(r.stderr || r.stdout).trim()}`);
	}
	return r.stdout;
}

async function truncateForModel(output: string, label: string): Promise<string> {
	const t = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!t.truncated) return t.content;
	const dir = await mkdtemp(join(tmpdir(), "kenari-for-pi-"));
	const file = join(dir, `${label}.txt`);
	await writeFile(file, output, "utf8");
	return `${t.content}\n\n[Output truncated: ${t.outputLines} of ${t.totalLines} lines (${formatSize(
		t.outputBytes,
	)} of ${formatSize(t.totalBytes)}). Full output saved to: ${file}]`;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default async function (pi: ExtensionAPI) {
	// --- Provider ---------------------------------------------------------
	let catalog: KenariModel[];
	try {
		catalog = await fetchCatalog();
		if (catalog.length === 0) catalog = FALLBACK_MODELS;
	} catch {
		catalog = FALLBACK_MODELS; // offline startup: refreshModels will fill in later
	}

	pi.registerProvider(PROVIDER, {
		name: "Kenari",
		baseUrl: `${BASE_URL}/v1`,
		api: "openai-completions",
		apiKey: "$KENARI_API_KEY",
		authHeader: true,
		headers: { "X-Kenari-Client": "pi" },
		models: catalog.map(toPiModel),
		// pi resolves the provider's key before calling refreshModels and reports
		// "Could not refresh kenari" when it is missing. Without a key the models are
		// unusable anyway, so only offer a refresh when one is set.
		...(hasApiKey()
			? {
					async refreshModels(context: { signal: AbortSignal }) {
						const fresh = await fetchCatalog(context.signal);
						if (fresh.length) catalog = fresh;
						return (fresh.length ? fresh : FALLBACK_MODELS).map(toPiModel);
					},
				}
			: {}),
	});

	// --- Tools ------------------------------------------------------------
	pi.registerTool({
		name: "kenari_tools",
		label: "Kenari tools",
		description:
			"List Kenari Connect tools available through the kenari CLI (e.g. web-search, ocr, transcribe, translate-audio), with their input schemas. Call this before kenari_tool to learn tool names and arguments.",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Filter tools by name or description" })),
			refresh: Type.Optional(Type.Boolean({ description: "Bypass the CLI's 5-minute tool cache" })),
		}),
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_id, params, signal, _onUpdate, ctx) {
			const args = ["tools"];
			if (params.query) args.push(params.query);
			if (params.refresh) args.push("--refresh");
			args.push("--json");
			const out = await cliOrThrow(args, { cwd: ctx.cwd, signal, timeout: 60_000 });
			return { content: [{ type: "text", text: await truncateForModel(out, "kenari-tools") }], details: undefined };
		},
	});

	pi.registerTool({
		name: "kenari_tool",
		label: "Kenari tool",
		description:
			"Run one Kenari Connect tool through `kenari tool <name>`. Paid tools are billed to the user's Kenari balance. " +
			"Pass tool inputs as a JSON object in `args` (schema from kenari_tools). Use `file` for tools that read a local file (ocr, transcribe, translate-audio). " +
			"Generated media is written under `outDir` (default ./kenari-media). Output is truncated to " +
			`${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.`,
		parameters: Type.Object({
			name: Type.String({ description: "Tool name, e.g. web-search" }),
			args: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), { description: 'Tool inputs, e.g. {"query": "harga api kenari"}' }),
			),
			file: Type.Optional(Type.String({ description: "Local file path for file-input tools" })),
			outDir: Type.Optional(Type.String({ description: "Directory for generated media (default ./kenari-media)" })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (!/^[a-z0-9][a-z0-9._-]*$/i.test(params.name)) throw new Error(`Invalid Kenari tool name: ${params.name}`);
			const args = ["tool", params.name];
			if (params.args && Object.keys(params.args).length) args.push("--args", JSON.stringify(params.args));
			if (params.file) args.push("--file", params.file);
			if (params.outDir) args.push("--out", params.outDir);
			args.push("--json");
			const out = await cliOrThrow(args, { cwd: ctx.cwd, signal, timeout: 300_000 });
			return {
				content: [{ type: "text", text: await truncateForModel(out, `kenari-tool-${params.name}`) }],
				details: { tool: params.name },
			};
		},
	});

	// --- /kenari command --------------------------------------------------
	const SUBCOMMANDS: Record<string, { args: string[]; description: string }> = {
		whoami: { args: ["whoami"], description: "Account, plan, balance, quota" },
		status: { args: ["status"], description: "Login, gateway, catalog, config, agents" },
		doctor: { args: ["doctor"], description: "Diagnose the Kenari CLI setup" },
		tools: { args: ["tools"], description: "List Connect tools" },
		harnesses: { args: ["harnesses"], description: "Coding agents the CLI knows about" },
		plan: { args: ["plan"], description: "Current subscription plan" },
	};

	pi.registerCommand("kenari", {
		description: "Kenari.id: whoami | status | doctor | tools | harnesses | plan | models",
		getArgumentCompletions: (prefix) =>
			[...Object.keys(SUBCOMMANDS), "models"]
				.filter((s) => s.startsWith(prefix.trim()))
				.map((s) => ({ value: s, label: s, description: SUBCOMMANDS[s]?.description ?? "Kenari models registered in pi" })),
		handler: async (rawArgs, ctx) => {
			const sub = rawArgs.trim().split(/\s+/)[0] || "whoami";
			if (sub === "models") {
				const ids = catalog.map((m) => `${PROVIDER}/${m.id}`);
				const src = allowedNote ? ` [${allowedNote}]` : "";
				ctx.ui.notify(`${ids.length} Kenari models in pi${src} (select with /model):\n${ids.join("\n")}`, "info");
				return;
			}
			const spec = SUBCOMMANDS[sub];
			if (!spec) {
				ctx.ui.notify(`Unknown subcommand "${sub}". Try: ${Object.keys(SUBCOMMANDS).join(", ")}, models`, "warning");
				return;
			}
			try {
				const r = await runKenari(spec.args, { cwd: ctx.cwd, timeout: 60_000 });
				const text = (r.stdout || r.stderr).trim() || "(no output)";
				ctx.ui.notify(r.code === 0 ? text : `kenari ${sub} exited ${r.code}: ${text}`, r.code === 0 ? "info" : "error");
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!hasApiKey() && ctx.hasUI) {
			ctx.ui.notify(
				"Kenari: KENARI_API_KEY is not set, so kenari/* models are hidden. Add `export KENARI_API_KEY=kn-...` to ~/.bashrc, open a new terminal, and restart pi.",
				"warning",
			);
			ctx.ui.setStatus("kenari", "kenari: no API key");
		}
	});
}
