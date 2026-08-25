import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import factory, { findPrRef, sessionNameFor, truncateSubject } from "../extensions/pr-session-title.ts";

const stubDir = mkdtempSync(join(tmpdir(), "pr-session-title-"));
const stubPath = join(stubDir, "gh");

const LONG_SUBJECT =
	"chore: bump a dependency to a version with a genuinely absurd and overlong descriptive summary line";
const SHORT_SUBJECT = "fix(scheduler): stop retrying cancelled jobs";

before(() => {
	writeFileSync(
		stubPath,
		[
			"#!/bin/sh",
			'case "$*" in',
			`  *4271*) printf '{"number":4271,"title":"${SHORT_SUBJECT}"}';;`,
			`  *4272*) printf '{"number":4272,"title":"${LONG_SUBJECT}"}';;`,
			'  *12345678*) echo "no such pull request" >&2; exit 1;;',
			"  *) echo unexpected >&2; exit 2;;",
			"esac",
		].join("\n"),
		"utf8",
	);
	chmodSync(stubPath, 0o755);
	process.env.PR_SESSION_TITLE_GH = stubPath;
});

after(() => {
	delete process.env.PR_SESSION_TITLE_GH;
});

type Harness = {
	/** Name the extension last set, or undefined while it has set none. */
	name: () => string | undefined;
	/** Resolves with the name once the extension renames the session. */
	renamed: Promise<string>;
	submit: (text: string) => Promise<void>;
	turn: (prompt: string) => Promise<void>;
};

type HarnessOptions = {
	sessionId?: string;
	/** A name the session already carries when the prompt arrives. */
	existingName?: string;
	/** omp's provenance for that name; upstream pi reports none. */
	titleSource?: string;
};

function harness({ sessionId = "session-1", existingName, titleSource }: HarnessOptions = {}): Harness {
	let name: string | undefined = existingName;
	const { promise: renamed, resolve: markRenamed } = Promise.withResolvers<string>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	// The managed-timer surface omp provides; capturing it makes the deferred
	// before_agent_start path run on demand instead of on the wall clock.
	let deferred: (() => void) | undefined;

	factory({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
		},
		getSessionName: () => name,
		setSessionName: async (next: string) => {
			name = next;
			markRenamed(next);
		},
	} as never);

	const ctx = {
		cwd: stubDir,
		sessionManager: { getSessionId: () => sessionId, titleSource },
		setTimeout: (handler: () => void) => {
			deferred = handler;
			return handler;
		},
	};

	return {
		name: () => name,
		renamed,
		submit: async (text: string) => {
			const handler = handlers.get("input");
			assert.ok(handler, "input handler registered");
			await handler({ type: "input", text, source: "interactive" }, ctx);
		},
		turn: async (prompt: string) => {
			const handler = handlers.get("before_agent_start");
			assert.ok(handler, "before_agent_start handler registered");
			await handler({ type: "before_agent_start", prompt }, ctx);
			assert.ok(deferred, "deferred work scheduled");
			deferred();
		},
	};
}

describe("findPrRef", () => {
	test("prefers a PR URL and keeps its repo", () => {
		assert.deepEqual(findPrRef("look at https://github.com/acme/widgets/pull/4271 please"), {
			repo: "acme/widgets",
			number: "4271",
		});
	});

	test("matches prose and hash forms", () => {
		assert.deepEqual(findPrRef("Review pull request 4271"), { number: "4271" });
		assert.deepEqual(findPrRef("PR#4271 needs a rebase"), { number: "4271" });
		assert.deepEqual(findPrRef("pr://4271"), { number: "4271" });
		assert.deepEqual(findPrRef("review #4271 please"), { number: "4271" });
	});

	test("ignores text with no PR reference and implausibly short numbers", () => {
		assert.equal(findPrRef("refactor the autopilot rule"), undefined);
		assert.equal(findPrRef("review pr 5 files"), undefined);
		assert.equal(findPrRef("release 1.2 is out"), undefined);
	});
});

describe("title formatting", () => {
	test("keeps short subjects verbatim", () => {
		assert.equal(truncateSubject("fix(api): drop the retry"), "fix(api): drop the retry");
	});

	test("clips long subjects on a word boundary", () => {
		const clipped = truncateSubject(`${"word ".repeat(30)}tail`);
		assert.ok(clipped.length <= 91, `unexpected length ${clipped.length}`);
		assert.ok(clipped.endsWith("\u2026"));
		assert.ok(!clipped.includes(" \u2026"));
	});

	test("says review only when the prompt is about reviewing", () => {
		const ref = { number: "42" };
		assert.equal(sessionNameFor("review pr 42", ref, "add a thing"), "PR review 42: add a thing");
		assert.equal(sessionNameFor("rebase pr 42", ref, "add a thing"), "PR 42: add a thing");
	});
});

describe("input handler", () => {
	test("names the session from the resolved PR title", async () => {
		const h = harness();
		await h.submit("review pull request 4271");
		assert.equal(h.name(), `PR review 4271: ${SHORT_SUBJECT}`);
	});

	test("resolves a PR named by URL", async () => {
		const h = harness();
		await h.submit("https://github.com/acme/widgets/pull/4271");
		assert.equal(h.name(), `PR 4271: ${SHORT_SUBJECT}`);
	});

	test("leaves the session unnamed when gh cannot resolve the PR", async () => {
		const h = harness();
		await h.submit("review pull request 12345678");
		assert.equal(h.name(), undefined);
	});

	test("ignores slash commands and prompts without a PR reference", async () => {
		const h = harness();
		await h.submit("/rename pr 4271 something");
		await h.submit("refactor the autopilot rule");
		assert.equal(h.name(), undefined);
	});

	test("attempts at most once per session", async () => {
		const h = harness();
		await h.submit("review pull request 12345678");
		await h.submit("actually review pull request 4271");
		assert.equal(h.name(), undefined);
	});

	test("truncates an overlong PR subject", async () => {
		const h = harness();
		await h.submit("review pull request 4272");
		assert.equal(h.name(), `PR review 4272: ${truncateSubject(LONG_SUBJECT)}`);
		assert.ok(h.name()?.endsWith("\u2026"), h.name());
	});

	test("leaves a deliberately named session alone", async () => {
		const h = harness({ existingName: "my careful notes" });
		await h.submit("review pull request 4271");
		assert.equal(h.name(), "my careful notes");
	});

	test("replaces a model-generated title", async () => {
		const h = harness({ existingName: "Review pull request 4271", titleSource: "auto" });
		await h.submit("review pull request 4271");
		assert.equal(h.name(), `PR review 4271: ${SHORT_SUBJECT}`);
	});
});

describe("before_agent_start handler", () => {
	test("names the session out of band", async () => {
		const h = harness({ sessionId: "session-turn" });
		await h.turn("review pull request 4271");
		assert.equal(await h.renamed, `PR review 4271: ${SHORT_SUBJECT}`);
	});
});
