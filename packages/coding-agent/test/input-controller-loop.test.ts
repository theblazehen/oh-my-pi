import { describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

const ORIGINAL = "original loop prompt";

function createLoopContext(options: {
	streaming?: boolean;
	compacting?: boolean;
	onInput?: boolean;
	extCommand?: string;
}) {
	const extensionRunner = options.extCommand
		? { hasHandlers: () => false, getCommand: (name: string) => (name === options.extCommand ? {} : undefined) }
		: undefined;
	const t = createInputContext({
		ctx: {
			loopModeEnabled: true,
			loopPrompt: ORIGINAL as string | undefined,
			handleBashCommand: vi.fn(),
			queueCompactionMessage: vi.fn(),
			onInputCallback: options.onInput ? vi.fn() : undefined,
			// Mirror handleLoopCommand: the command owns the prompt and hands it back to the dispatcher.
			handleLoopCommand: vi.fn(async (args: string) => args.replace(/^(?:\/loop )?\d+ /, "")),
		},
		session: {
			isStreaming: options.streaming ?? false,
			isCompacting: options.compacting ?? false,
			extensionRunner,
			prompt: vi.fn(async () => true),
		},
	});
	// Mirror InteractiveMode: a settled `/loop` submission commits its prompt; a failed one rolls back.
	const finishLoopCommandSubmission = vi.fn((prompt: string, error?: unknown) => {
		if (error === undefined) t.ctx.loopPrompt = prompt;
	});
	const pauseLoop = vi.fn();
	Object.assign(t.ctx, { finishLoopCommandSubmission, pauseLoop });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	return { ...t, controller, finishLoopCommandSubmission, pauseLoop };
}

describe("loop mode interjections", () => {
	it("never captures typed input as the loop prompt", async () => {
		const t = createLoopContext({ onInput: true });
		t.ctx.loopModePaused = true;
		submitDraft(t.editor, "resume with this");
		await t.controller.waitForSubmissionDispatches();
		expect(t.ctx.loopPrompt).toBe(ORIGINAL);
		expect(t.finishLoopCommandSubmission).not.toHaveBeenCalled();
		expect(t.ctx.onInputCallback).toHaveBeenCalledTimes(1);
	});

	// `outcome`: what AgentSession.prompt reports — a started turn, local consumption (void custom command), or rejection.
	// `settled`: the `/loop` prompt and whether its submission failed; omitted for one-off input the loop never sees.
	it.each([
		[
			"keeps the original prompt when steering mid-turn",
			{ streaming: true },
			"one-off correction",
			"ok",
			ORIGINAL,
			undefined,
		],
		[
			"keeps the original prompt for idle one-off input",
			{ onInput: true },
			"one-off correction",
			"ok",
			ORIGINAL,
			undefined,
		],
		["keeps the original prompt when a one-off is consumed locally", {}, "/void-cmd", "local", ORIGINAL, undefined],
		["keeps the original prompt when a one-off is rejected", {}, "direct body", "reject", ORIGINAL, undefined],
		[
			"records an inline /loop prompt while streaming",
			{ streaming: true },
			"/loop 3 inline loop body",
			"ok",
			"inline loop body",
			["inline loop body", false],
		],
		[
			"records an inline /loop prompt queued during compaction",
			{ compacting: true },
			"/loop 3 compact loop body",
			"ok",
			"compact loop body",
			["compact loop body", false],
		],
		[
			"submits explicit loop shell syntax as model text",
			{},
			"/loop 3 !echo hi",
			"ok",
			"!echo hi",
			["!echo hi", false],
		],
		[
			"retains explicit loop text queued during compaction",
			{ compacting: true, extCommand: "ext-cmd" },
			"/loop 3 /ext-cmd args",
			"ok",
			"/ext-cmd args",
			["/ext-cmd args", false],
		],
		[
			"rolls back a streamed body consumed locally",
			{ streaming: true },
			"/loop 3 /void-cmd",
			"local",
			ORIGINAL,
			["/void-cmd", true],
		],
		[
			"rolls back a streamed inline body that is rejected",
			{ streaming: true },
			"/loop 3 new body",
			"reject",
			ORIGINAL,
			["new body", true],
		],
	] as const)("%s", async (_name, options, input, outcome, loopPrompt, settled) => {
		const t = createLoopContext(options);
		if (outcome === "local") t.session.prompt.mockResolvedValueOnce(false);
		if (outcome === "reject") t.session.prompt.mockRejectedValueOnce(new Error("attachment too large"));
		submitDraft(t.editor, input);
		await t.controller.waitForSubmissionDispatches();

		expect(t.ctx.loopPrompt).toBe(loopPrompt);
		if (settled) {
			const [prompt, failed] = settled;
			expect(t.finishLoopCommandSubmission).toHaveBeenCalledTimes(1);
			expect(t.finishLoopCommandSubmission.mock.calls[0]?.[0]).toBe(prompt);
			if (failed) expect(t.finishLoopCommandSubmission.mock.calls[0]?.[1]).toBeDefined();
			else expect(t.finishLoopCommandSubmission.mock.calls[0]?.[1]).toBeUndefined();
		} else {
			expect(t.finishLoopCommandSubmission).not.toHaveBeenCalled();
		}
		// Only Esc or a failed loop iteration pauses the loop; dispatch outcomes never do.
		expect(t.pauseLoop).not.toHaveBeenCalled();
		if (outcome === "reject") expect(t.ctx.showError).toHaveBeenCalledWith("attachment too large");
		if ("compacting" in options) expect(t.ctx.queueCompactionMessage).toHaveBeenCalledTimes(1);
		else expect(t.ctx.handleBashCommand).not.toHaveBeenCalled();
		if ("onInput" in options) expect(t.ctx.onInputCallback).toHaveBeenCalledTimes(1);
		else if (!("compacting" in options)) expect(t.session.prompt).toHaveBeenCalledTimes(1);
	});
});
