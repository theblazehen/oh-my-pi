import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import * as loopCondition from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import type { LoopConditionVerdict } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import { cfgLoopMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode loop auto-submit", () => {
	const harness = useModeHarness({}, "all");
	let mode: InteractiveMode;
	let session: AgentSession;
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	/** Session activity flags the loop gate reads; every test starts idle. */
	const busy = { isCompacting: false, isStreaming: false, hasPostPromptWork: false, isRunActive: false };

	beforeAll(async () => {
		({ mode, session } = harness);
		const filePath = path.join(harness.dir, "recap.md");
		await Bun.write(filePath, "---\nname: recap\n---\nSummarize recent changes.\n");
		mode.skillCommands.set("skill:recap", {
			name: "recap",
			description: "",
			filePath,
			baseDir: harness.dir,
			source: "test",
		});
	});

	beforeEach(() => {
		vi.useFakeTimers();
		cfgLoopMode.set(settings, "prompt");
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		vi.spyOn(mode, "ensureWorkingRow").mockImplementation(() => {});
		for (const key in busy) {
			busy[key as keyof typeof busy] = false;
			Object.defineProperty(session, key, { configurable: true, get: () => busy[key as keyof typeof busy] });
		}
	});

	afterEach(async () => {
		mode.disableLoopMode("Loop mode disabled.");
		mode.cancelPendingSubmission();
		mode.composer.setDraft("");
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		pendingInput = undefined;
		mode.vibeModeEnabled = false;
		for (const key in busy) Reflect.deleteProperty(session, key);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Enables the loop with `prompt` and collects what `getUserInput` resolves. */
	function armLoop(prompt: string): SubmittedUserInput[] {
		const resolved: SubmittedUserInput[] = [];
		mode.loopModeEnabled = true;
		mode.loopPrompt = prompt;
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => resolved.push(input));
		return resolved;
	}

	/** Fires the loop timer and drains the follow-up microtasks. */
	async function tick(ms = 800): Promise<void> {
		vi.advanceTimersByTime(ms);
		for (let i = 0; i < 3; i++) await Promise.resolve();
	}

	function stubCondition(verdict: LoopConditionVerdict, command = "test -f GO") {
		mode.loopCondition = { command, until: false };
		return vi.spyOn(loopCondition, "evaluateLoopCondition").mockResolvedValue(verdict);
	}

	/** A condition that stays in flight until the returned `pending` settles. */
	function inFlightCondition() {
		const pending = Promise.withResolvers<LoopConditionVerdict>();
		let signal: AbortSignal | undefined;
		vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async (_condition, options) => {
			signal = options.signal;
			return await pending.promise;
		});
		mode.loopCondition = { command: "sleep 30", until: false };
		return { pending, aborted: () => signal?.aborted };
	}

	function expectResetLoopDisabled(resolved: SubmittedUserInput[], showStatus: unknown): void {
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(showStatus).toHaveBeenCalledWith("Exit vibe mode before using reset loops. Loop mode disabled.");
	}

	// A paused run (`agent_pause` while background work holds it open) is not the
	// end of an iteration: neither the condition nor the budget runs until it ends.
	it.each(["isCompacting", "hasPostPromptWork", "isRunActive"] as const)(
		"holds the next iteration, its condition, and its budget while %s",
		async flag => {
			busy[flag] = true;
			const evaluate = stubCondition({ kind: "continue" });
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const resolved = armLoop("check progress");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(evaluate).not.toHaveBeenCalled();
			expect(mode.loopLimit).toEqual(limit);

			busy[flag] = false;
			await tick();
			expect(evaluate.mock.calls.map(call => call[0])).toEqual([{ command: "test -f GO", until: false }]);
			expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
			expect(resolved.map(input => input.text)).toEqual(["check progress"]);
			expect(mode.loopModeEnabled).toBe(true);
		},
	);

	it("holds the next iteration while the composer has a draft, then submits once it empties", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		mode.loopLimit = { ...limit };
		const resolved = armLoop("check progress");
		mode.composer.setDraft("half-typed message");

		await tick();
		await tick();
		expect(resolved).toHaveLength(0);
		expect(mode.composer.text()).toBe("half-typed message");
		expect(mode.loopLimit).toEqual(limit);

		mode.composer.setDraft("");
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["check progress"]);
		expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
	});

	it("ends a loop whose time limit passed while the composer held a draft, keeping the draft", async () => {
		mode.loopLimit = { kind: "duration", durationMs: 60_000, deadlineMs: Date.now() - 1 };
		const resolved = armLoop("check progress");
		mode.composer.setDraft("half-typed message");

		await tick();
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.composer.text()).toBe("half-typed message");
	});

	it("holds the next iteration for an image-only draft and resumes once its chip is deleted", async () => {
		const resolved = armLoop("check progress");
		mode.composer.attachImage({ type: "image", mimeType: "image/png", data: "AAAA" });

		await tick();
		expect(resolved).toHaveLength(0);

		mode.composer.field.fieldSelection!.anchor = 0;
		mode.composer.setCursor(mode.composer.text().length);
		mode.composer.cutSelection();
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["check progress"]);
	});

	it("does not recompact when a compact loop turn starts another prompt before resubmitting", async () => {
		cfgLoopMode.set(settings, "compact");
		const compact = vi.spyOn(mode, "handleCompactCommand").mockImplementation(async () => {
			busy.isStreaming = true;
			return "ok";
		});
		const resolved = armLoop("repeat after compact");

		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved).toHaveLength(0);

		busy.isStreaming = false;
		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved.map(input => input.text)).toEqual(["repeat after compact"]);
	});

	it("disables reset loops when vibe blocks the session transition", async () => {
		cfgLoopMode.set(settings, "reset");
		mode.vibeModeEnabled = true;
		const showStatus = vi.spyOn(mode, "showStatus");
		const resolved = armLoop("do not resubmit");

		await tick();
		expectResetLoopDisabled(resolved, showStatus);
	});

	/** Runs `/loop <args>` and settles its delivery as accepted, as the submit path does. */
	async function acceptLoopCommand(args: string): Promise<string> {
		const prompt = await mode.handleLoopCommand(args);
		if (!prompt) throw new Error(`Expected /loop ${args} to return a prompt`);
		mode.finishLoopCommandSubmission(prompt);
		return prompt;
	}

	/** Collects what `getUserInput` resolves without arming the loop. */
	function awaitInput(): SubmittedUserInput[] {
		const resolved: SubmittedUserInput[] = [];
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => resolved.push(input));
		return resolved;
	}

	it("captures an inline prompt immediately and reports running, paused, resumed, and disabled states", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		expect(await acceptLoopCommand("3 repeat this")).toBe("repeat this");
		expect(mode.loopPrompt).toBe("repeat this");
		expect(mode.statusLine.facts().loop).toEqual({ state: "running", limit });

		mode.pauseLoop();
		expect(mode.loopPrompt).toBe("repeat this");
		expect(mode.statusLine.facts().loop).toEqual({ state: "paused", limit });

		await mode.handleLoopCommand("resume");
		expect(mode.loopPrompt).toBe("repeat this");
		expect(mode.statusLine.facts().loop).toEqual({ state: "running", limit });

		mode.disableLoopMode();
		expect(mode.statusLine.facts().loop).toBeUndefined();
	});

	it("atomically replaces an active prompt, resets its limit, and cancels the stale timer", async () => {
		expect(await acceptLoopCommand("5 original prompt")).toBe("original prompt");

		const resolved = awaitInput();
		expect(await mode.handleLoopCommand("2 replacement prompt")).toBe("replacement prompt");
		mode.finishLoopCommandSubmission("replacement prompt");

		expect(mode.loopPrompt).toBe("replacement prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 2, remaining: 2 });
		expect(mode.loopModePaused).toBe(false);
		await tick();
		// The old scheduled prompt must not race the replacement returned for immediate submission.
		expect(resolved).toHaveLength(0);
		await mode.handleLoopCommand("resume");
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["replacement prompt"]);
		mode.finishPendingSubmission(resolved[0]);

		expect(await acceptLoopCommand("now unbounded")).toBe("now unbounded");
		expect(mode.loopPrompt).toBe("now unbounded");
		expect(mode.loopLimit).toBeUndefined();
	});

	it("keeps a paused prompt dormant until resume schedules it through the normal delay", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		expect(await acceptLoopCommand("3 retained prompt")).toBe("retained prompt");
		mode.pauseLoop();

		const resolved = awaitInput();
		await tick(2_400);
		expect(resolved).toHaveLength(0);
		expect(mode.loopPrompt).toBe("retained prompt");
		expect(mode.loopLimit).toEqual(limit);

		await mode.handleLoopCommand("resume");
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBe("retained prompt");
		expect(mode.loopLimit).toEqual(limit);
		await tick();

		expect(resolved.map(input => input.text)).toEqual(["retained prompt"]);
		expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
		mode.finishPendingSubmission(resolved[0]);
	});

	it("does not submit after pausing a deferred blocked iteration", async () => {
		busy.isCompacting = true;
		expect(await acceptLoopCommand("retained prompt")).toBe("retained prompt");

		const resolved = awaitInput();
		await tick();
		expect(resolved).toHaveLength(0);

		mode.pauseLoop();
		busy.isCompacting = false;
		await tick(1_600);
		expect(resolved).toHaveLength(0);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBe("retained prompt");

		await mode.handleLoopCommand("resume");
		await tick();
		expect(resolved).toHaveLength(1);
		mode.finishPendingSubmission(resolved[0]);
	});

	/** Stubs the `action` loop step so it stays in flight until the returned gate resolves. */
	function gateLoopAction(action: "compact" | "reset") {
		cfgLoopMode.set(settings, action);
		const gate = Promise.withResolvers<void>();
		const spy =
			action === "compact"
				? vi.spyOn(mode, "handleCompactCommand").mockImplementation(async () => {
						await gate.promise;
						return "ok";
					})
				: vi.spyOn(mode, "handleClearCommand").mockImplementation(async () => {
						await gate.promise;
					});
		return { gate, spy };
	}

	it.each(["compact", "reset"] as const)(
		"preserves the remaining count when paused during an awaited %s action",
		async action => {
			const { gate, spy } = gateLoopAction(action);
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			expect(await acceptLoopCommand("3 retained prompt")).toBe("retained prompt");

			const resolved = awaitInput();
			await tick();
			expect(spy).toHaveBeenCalledTimes(1);
			expect(mode.loopLimit).toEqual(limit);

			mode.pauseLoop();
			gate.resolve();
			await tick(0);
			await tick(1_600);
			expect(resolved).toHaveLength(0);
			expect(mode.loopModePaused).toBe(true);
			expect(mode.loopPrompt).toBe("retained prompt");
			expect(mode.loopLimit).toEqual(limit);

			await mode.handleLoopCommand("resume");
			await tick();
			await tick(0);
			expect(resolved.map(input => input.text)).toEqual(["retained prompt"]);
			expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
			mode.finishPendingSubmission(resolved[0]);
		},
	);

	it.each(["compact", "reset"] as const)(
		"waits for an in-flight %s action before applying a replacement",
		async action => {
			const { gate, spy } = gateLoopAction(action);
			expect(await acceptLoopCommand("3 original prompt")).toBe("original prompt");

			const resolved = awaitInput();
			await tick();
			expect(spy).toHaveBeenCalledTimes(1);

			let replacementSettled = false;
			const replacement = mode.handleLoopCommand("2 replacement prompt").then(prompt => {
				replacementSettled = true;
				return prompt;
			});
			await tick(0);
			expect(replacementSettled).toBe(false);
			expect(mode.loopModePaused).toBe(true);
			expect(mode.loopPrompt).toBe("original prompt");

			gate.resolve();
			await tick(0);
			expect(await replacement).toBe("replacement prompt");
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(true);
			expect(mode.loopModePaused).toBe(false);
			expect(mode.loopPrompt).toBe("replacement prompt");
			expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 2, remaining: 2 });
			mode.finishLoopCommandSubmission("replacement prompt");
		},
	);

	it("restores the prior retained loop when replacement delivery is rejected", async () => {
		expect(await acceptLoopCommand("4 original prompt")).toBe("original prompt");
		mode.pauseLoop();

		expect(await mode.handleLoopCommand("2 replacement prompt")).toBe("replacement prompt");
		expect(mode.loopPrompt).toBe("replacement prompt");
		expect(mode.loopModePaused).toBe(false);

		mode.finishLoopCommandSubmission("replacement prompt", new Error("queue rejected"));

		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBe("original prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 4, remaining: 4 });
	});

	it("reschedules a prior running loop when replacement delivery is rejected", async () => {
		vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async condition =>
			condition.command === "true" ? { kind: "continue" } : { kind: "halt", message: "replacement gate" },
		);
		expect(await acceptLoopCommand("4 --while 'true' original prompt")).toBe("original prompt");
		const resolved = awaitInput();

		expect(await mode.handleLoopCommand("2 --until 'false' replacement prompt")).toBe("replacement prompt");
		mode.finishLoopCommandSubmission("replacement prompt", new Error("queue rejected"));

		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBe("original prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 4, remaining: 4 });
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["original prompt"]);
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 4, remaining: 3 });
		mode.finishPendingSubmission(resolved[0]);
	});

	it("returns to disabled when the first loop prompt is rejected", async () => {
		expect(await mode.handleLoopCommand("first prompt")).toBe("first prompt");
		expect(mode.loopModeEnabled).toBe(true);

		mode.finishLoopCommandSubmission("first prompt", new Error("model unavailable"));

		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(mode.loopLimit).toBeUndefined();
	});

	it("does not undo an explicit pause when pending replacement delivery later rejects", async () => {
		expect(await acceptLoopCommand("4 original prompt")).toBe("original prompt");
		expect(await mode.handleLoopCommand("2 replacement prompt")).toBe("replacement prompt");

		mode.pauseLoop();
		mode.finishLoopCommandSubmission("replacement prompt", new Error("late rejection"));

		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBe("replacement prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 2, remaining: 2 });
	});

	it("ignores a stale rejection after a newer replacement command takes ownership", async () => {
		expect(await acceptLoopCommand("4 original prompt")).toBe("original prompt");
		expect(await mode.handleLoopCommand("3 intermediate prompt")).toBe("intermediate prompt");
		expect(await mode.handleLoopCommand("2 latest prompt")).toBe("latest prompt");

		mode.finishLoopCommandSubmission("intermediate prompt", new Error("stale rejection"));

		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBe("latest prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 2, remaining: 2 });
		mode.finishLoopCommandSubmission("latest prompt");
	});

	it.each(["", "stop", "off"])("stops and clears retained state through /loop %p", async command => {
		expect(await acceptLoopCommand("4 retained prompt")).toBe("retained prompt");
		mode.pauseLoop();

		expect(await mode.handleLoopCommand(command)).toBeUndefined();
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(mode.loopLimit).toBeUndefined();
	});

	it.each(["", "3"])("does not arm a disabled loop without a prompt (/loop %p)", async args => {
		const showError = vi.spyOn(mode, "showError");

		expect(await mode.handleLoopCommand(args)).toBeUndefined();
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(mode.loopLimit).toBeUndefined();
		expect(showError).toHaveBeenCalledWith(expect.stringContaining("/loop stop"));
		expect(showError).toHaveBeenCalledWith(expect.stringContaining("/loop off"));
	});

	it("uses update as an explicit replace-and-resume alias", async () => {
		expect(await acceptLoopCommand("4 retained prompt")).toBe("retained prompt");
		mode.pauseLoop();

		expect(await mode.handleLoopCommand("update 2 replacement prompt")).toBe("replacement prompt");
		mode.finishLoopCommandSubmission("replacement prompt");
		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(false);
		expect(mode.loopPrompt).toBe("replacement prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 2, remaining: 2 });
	});

	it("requires a prompt for update without mutating the retained loop", async () => {
		expect(await acceptLoopCommand("4 retained prompt")).toBe("retained prompt");
		mode.pauseLoop();
		const showError = vi.spyOn(mode, "showError");

		expect(await mode.handleLoopCommand("update")).toBeUndefined();
		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBe("retained prompt");
		expect(mode.loopLimit).toEqual({ kind: "iterations", initial: 4, remaining: 4 });
		expect(showError).toHaveBeenCalledWith(expect.stringContaining("Usage: /loop"));
	});

	describe("continue condition", () => {
		// A halted iteration never ran, so `/loop 3 --until ...` keeps all 3 remaining.
		it("disables the loop without submitting or spending budget when the condition halts", async () => {
			const message = "Loop condition `bun test` is now satisfied. Loop mode disabled.";
			stubCondition({ kind: "halt", message }, "bun test");
			const showStatus = vi.spyOn(mode, "showStatus");
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const observed = mode.loopLimit;
			const resolved = armLoop("fix the tests");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(false);
			expect(showStatus).toHaveBeenCalledWith(message);
			expect(observed).toEqual(limit);
		});

		// Esc between iterations kills the condition and skips the iteration without
		// tearing down loop mode; the late verdict must not resurrect it.
		it("aborts an in-flight condition on pause and ignores its late verdict", async () => {
			const { pending, aborted } = inFlightCondition();
			const resolved = armLoop("keep going");
			await tick();
			expect(aborted()).toBe(false);

			mode.pauseLoop();
			expect(aborted()).toBe(true);
			expect(mode.loopModeEnabled).toBe(true);
			expect(mode.loopModePaused).toBe(true);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(true);
		});

		// A manual submit supersedes the gate without taking over the loop, even when it
		// repeats the loop prompt; otherwise a `sleep 30`-style condition keeps running beside it.
		it.each(["a different manual prompt", "owned prompt"])(
			"cancels the gate for a manual submission (%s) without replacing or pausing the owned loop",
			async manual => {
				const { pending, aborted } = inFlightCondition();
				const resolved = armLoop("owned prompt");
				await tick();
				expect(aborted()).toBe(false);

				const submission = mode.startPendingSubmission({ text: manual });
				expect(aborted()).toBe(true);
				pending.resolve({ kind: "halt", message: "stale gate" });
				await tick(0);
				expect(resolved).toHaveLength(0);
				expect(mode.loopPrompt).toBe("owned prompt");
				expect(mode.loopModeEnabled).toBe(true);
				expect(mode.loopModePaused).toBe(false);
				mode.finishPendingSubmission(submission);
			},
		);

		// An explicit `/loop` replacement owns the loop, even when it repeats the same prompt:
		// the stale verdict must neither halt nor resubmit the replaced iteration.
		it.each(["a replacement loop prompt", "keep going"])(
			"aborts an in-flight condition when /loop %s replaces its prompt",
			async replacement => {
				const { pending, aborted } = inFlightCondition();
				armLoop("keep going");
				await tick();
				expect(aborted()).toBe(false);

				await acceptLoopCommand(replacement);
				expect(aborted()).toBe(true);
				pending.resolve({ kind: "halt", message: "stale gate" });
				await tick(0);
				expect(mode.loopPrompt).toBe(replacement);
				expect(mode.loopModeEnabled).toBe(true);
			},
		);

		// The pre-gate vibe guard is stale once the condition is awaiting; the loop
		// must disable on the entering /vibe transition, settled or still activating.
		it.each([
			["after /vibe settles", true],
			["while /vibe tool activation is in flight", false],
		])("disables a reset loop when the condition resolves %s", async (_label, vibeSettles) => {
			cfgLoopMode.set(settings, "reset");
			const { pending } = inFlightCondition();
			const clear = vi.spyOn(mode, "handleClearCommand");
			const showStatus = vi.spyOn(mode, "showStatus");
			const vibeGate = Promise.withResolvers<void>();
			if (vibeSettles) vibeGate.resolve();
			vi.spyOn(session, "activateVibeTools").mockImplementation(() => vibeGate.promise);
			const resolved = armLoop("reset me");
			await tick();

			const vibeEnter = mode.handleVibeModeCommand();
			if (vibeSettles) await vibeEnter;
			else await tick(0);
			expect(mode.vibeModeEnabled).toBe(vibeSettles);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(clear).not.toHaveBeenCalled();
			expectResetLoopDisabled(resolved, showStatus);

			vibeGate.resolve();
			await vibeEnter;
			expect(mode.vibeModeEnabled).toBe(true);
		});
	});

	it("resubmits a /skill: prompt dispatched inline by the submit handler", async () => {
		new InputController(mode).setupEditorSubmitHandler();
		const promptCustomMessage = vi.spyOn(session, "promptCustomMessage").mockResolvedValue(true);
		const resolved = armLoop("/skill:recap go");

		await mode.composer.onSubmit?.("/skill:recap go", ["/skill:recap go"]);
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(mode.loopPrompt).toBe("/skill:recap go");
		expect(resolved).toHaveLength(0);

		await tick();
		expect(resolved.map(input => input.text)).toEqual(["/skill:recap go"]);
	});

	// A plain loop prompt paints an optimistic user row; a skill's row comes from
	// the dispatched custom message instead.
	it.each([
		["/skill:recap go", 0],
		["repeat this", 1],
	])("paints the right optimistic user rows when resubmitting %s", async (prompt, rows) => {
		const resolved = armLoop(prompt);

		await tick();
		expect(resolved.map(input => input.text)).toEqual([prompt]);
		expect(mode.addMessageToChat).toHaveBeenCalledTimes(rows);
	});
});
