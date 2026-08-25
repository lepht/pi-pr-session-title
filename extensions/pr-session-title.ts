// Names PR-review sessions after the pull request's actual subject, e.g.
//   "PR review 4271: fix(scheduler): stop retrying cancelled jobs"
// instead of a title model's echo of your first message ("Review pull request 4271").
//
// Runs once per session, on the first prompt that references a PR. Two hook points:
//
//   input               In the TUI this is awaited before the built-in auto-title
//                       check, and auto-titling is skipped when the session already
//                       has a name, so a resolved PR title replaces it rather than
//                       racing it.
//   before_agent_start  Covers entry paths that never emit `input` (initial argv
//                       prompt, -p/print mode). Applied out-of-band so the turn is
//                       never delayed; `pi.setSessionName` records a user-sourced
//                       title, which auto-generated titles never overwrite.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);

const GH_TIMEOUT_MS = 8_000;
const GH_MAX_OUTPUT = 1 << 20;
const MAX_SUBJECT_CHARS = 90;

const PR_URL = /github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/i;
const PR_WORD = /\b(?:prs?|pull\s*requests?)\b[^0-9A-Za-z]{0,12}#?(\d{2,8})\b/i;
const PR_HASH = /(?:^|\s)#(\d{3,8})\b/;
const REVIEWING = /\breview(?:s|ed|ing)?\b/i;

export type PrRef = { number: string; repo?: string };

/** First PR reference in `text`: full URL, "pr 123"/"pull request 123", or "#123". */
export function findPrRef(text: string): PrRef | undefined {
	const url = PR_URL.exec(text);
	if (url) return { repo: url[1], number: url[2] };
	const word = PR_WORD.exec(text);
	if (word) return { number: word[1] };
	const hash = PR_HASH.exec(text);
	if (hash) return { number: hash[1] };
	return undefined;
}

/** Keeps terminal titles readable: clip on a word boundary when one is close. */
export function truncateSubject(subject: string): string {
	if (subject.length <= MAX_SUBJECT_CHARS) return subject;
	const cut = subject.slice(0, MAX_SUBJECT_CHARS);
	const lastSpace = cut.lastIndexOf(" ");
	const kept = lastSpace > MAX_SUBJECT_CHARS - 20 ? cut.slice(0, lastSpace) : cut;
	return `${kept.trimEnd()}\u2026`;
}

export function sessionNameFor(text: string, ref: PrRef, subject: string): string {
	const kind = REVIEWING.test(text) ? "PR review" : "PR";
	return `${kind} ${ref.number}: ${truncateSubject(subject)}`;
}

function readPrTitle(payload: unknown): string | undefined {
	if (!payload || typeof payload !== "object" || !("title" in payload)) return undefined;
	const title = payload.title;
	if (typeof title !== "string") return undefined;
	return title.trim() || undefined;
}

/** `gh pr view`, or undefined for any failure: no gh, no auth, no such PR, timeout. */
export async function fetchPrTitle(ref: PrRef, cwd: string): Promise<string | undefined> {
	const args = ["pr", "view", ref.number, "--json", "number,title"];
	if (ref.repo) args.push("--repo", ref.repo);
	try {
		// PR_SESSION_TITLE_GH covers a non-standard GitHub CLI location.
		const { stdout } = await run(process.env.PR_SESSION_TITLE_GH ?? "gh", args, {
			cwd,
			timeout: GH_TIMEOUT_MS,
			maxBuffer: GH_MAX_OUTPUT,
		});
		return readPrTitle(JSON.parse(stdout));
	} catch {
		return undefined;
	}
}

// omp hands extensions managed timers that contain a throwing callback; upstream pi
// does not expose them. Read the optional surface, fall back to a global timer.
type TimerHost = { setTimeout?: (handler: () => void, ms: number) => unknown };

function defer(ctx: ExtensionContext, handler: () => void): void {
	const host = ctx as TimerHost;
	if (typeof host.setTimeout === "function") {
		host.setTimeout(handler, 0);
		return;
	}
	setTimeout(handler, 0).unref?.();
}

// `logger` is present on omp's ExtensionAPI, absent upstream. `titleSource` is omp's
// session-name provenance ("auto" for a model-generated title, "user" otherwise);
// upstream pi has no provenance at all, so an existing name there is always explicit.
type LoggerHost = { logger?: { warn?: (message: string, meta?: Record<string, unknown>) => void } };
type TitledSessionManager = { titleSource?: string };

export default function (pi: ExtensionAPI) {
	// `logger` is present on omp's ExtensionAPI; absent upstream, hence the cast.
	const logger = (pi as LoggerHost).logger;
	const attemptedSessions = new Set<string>();

	async function nameFromPr(text: string, ctx: ExtensionContext): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed || trimmed.startsWith("/")) return;

		const sessionId = ctx.sessionManager.getSessionId();
		if (attemptedSessions.has(sessionId)) return;

		const ref = findPrRef(trimmed);
		if (!ref) return;
		attemptedSessions.add(sessionId);

		// Never overwrite a deliberately chosen name. An "auto" title is the model's
		// guess at this same prompt, so replacing it is the whole point.
		const existing = pi.getSessionName();
		if (existing && (ctx.sessionManager as TitledSessionManager).titleSource !== "auto") return;

		const subject = await fetchPrTitle(ref, ctx.cwd);
		if (!subject) return;
		if (ctx.sessionManager.getSessionId() !== sessionId) return;

		await pi.setSessionName(sessionNameFor(trimmed, ref, subject));
	}

	// Interactive: on omp this is awaited before the auto-title check, so it replaces
	// the model title rather than racing it. On pi it is the only title source.
	pi.on("input", async (event, ctx) => {
		if (typeof event.text !== "string") return;
		try {
			await nameFromPr(event.text, ctx);
		} catch (error) {
			logger?.warn?.("pr-session-title: input rename failed", { error: String(error) });
		}
	});

	// Non-interactive entry paths: apply out-of-band so the turn is never delayed.
	pi.on("before_agent_start", (event, ctx) => {
		const prompt = event.prompt;
		if (typeof prompt !== "string") return;
		defer(ctx, () => {
			nameFromPr(prompt, ctx).catch((error: unknown) => {
				logger?.warn?.("pr-session-title: turn rename failed", { error: String(error) });
			});
		});
	});
}
