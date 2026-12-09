import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

/**
 * Regression: a submission arriving while the main loop has no input waiter
 * (`onInputCallback === undefined` — post-turn epilogue, retry backoff, or a
 * scheduled continue) and the session is neither streaming nor compacting fell
 * through every branch of the submit ladder and vanished. It must start a real
 * prompt directly, recorded as a local submission so its delivery does not
 * clobber the editor.
 */
function createContext(ctx: object = {}) {
	const t = createInputContext({ ctx });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		submitDraft(t.editor, text);
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, controller, submit };
}

function installLoopCommandLifecycle(ctx: InteractiveModeContext) {
	let pending:
		| {
				prompt: string;
				enabled: boolean;
				paused: boolean;
				loopPrompt: string | undefined;
				limit: InteractiveModeContext["loopLimit"];
		  }
		| undefined;
	const handleLoopCommand = vi.fn(async (args = "") => {
		const prompt = args.replace(/^update\s+/i, "").trim();
		pending = {
			prompt,
			enabled: ctx.loopModeEnabled,
			paused: ctx.loopModePaused,
			loopPrompt: ctx.loopPrompt,
			limit: ctx.loopLimit ? { ...ctx.loopLimit } : undefined,
		};
		ctx.loopModeEnabled = true;
		ctx.loopModePaused = false;
		ctx.loopPrompt = prompt;
		ctx.loopLimit = undefined;
		return prompt;
	});
	const finishLoopCommandSubmission = vi.fn((prompt: string, error?: unknown) => {
		if (!pending || pending.prompt !== prompt) return;
		if (error !== undefined) {
			ctx.loopModeEnabled = pending.enabled;
			ctx.loopModePaused = pending.paused;
			ctx.loopPrompt = pending.loopPrompt;
			ctx.loopLimit = pending.limit ? { ...pending.limit } : undefined;
		}
		pending = undefined;
	});
	ctx.handleLoopCommand = handleLoopCommand;
	ctx.finishLoopCommandSubmission = finishLoopCommandSubmission;
	return { handleLoopCommand, finishLoopCommandSubmission };
}

describe("InputController orphaned submit", () => {
	it.each([
		{ label: "bash", prompt: "!printf literal" },
		{ label: "python", prompt: "$ print('literal')" },
	] as const)("submits a command-owned $label loop prompt literally", async ({ prompt }) => {
		const delivered = vi.fn((_input: SubmittedUserInput) => {});
		const t = createContext({ onInputCallback: delivered, handleBashCommand: vi.fn(), handlePythonCommand: vi.fn() });
		installLoopCommandLifecycle(t.ctx);

		await t.submit(`/loop ${prompt}`);

		expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
			expect.objectContaining({ text: prompt, loopCommandPrompt: prompt }),
			{ clearEditor: false },
		);
		expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ text: prompt, loopCommandPrompt: prompt }));
		expect(t.ctx.handleBashCommand).not.toHaveBeenCalled();
		expect(t.ctx.handlePythonCommand).not.toHaveBeenCalled();
	});

	it("submits a known-skill loop prompt literally instead of invoking the skill", async () => {
		const tempDir = TempDir.createSync("@pi-loop-literal-skill-");
		try {
			const skillPath = path.join(tempDir.path(), "test-skill.md");
			await Bun.write(skillPath, "---\nname: test-skill\n---\nDo the thing.\n");
			const delivered = vi.fn((_input: SubmittedUserInput) => {});
			const t = createContext({ onInputCallback: delivered });
			t.ctx.skillCommands.set("skill:test-skill", {
				name: "test-skill",
				description: "",
				filePath: skillPath,
				baseDir: tempDir.path(),
				source: "test",
			});
			installLoopCommandLifecycle(t.ctx);
			const prompt = "/skill:test-skill literal argument";

			await t.submit(`/loop ${prompt}`);

			expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ text: prompt, loopCommandPrompt: prompt }));
		} finally {
			tempDir.removeSync();
		}
	});

	it("routes idle Ctrl+Enter loop replacement through the installed input waiter", async () => {
		const delivered = vi.fn((_input: SubmittedUserInput) => {});
		const t = createContext({ onInputCallback: delivered, loopModeEnabled: true, loopPrompt: "original prompt" });
		installLoopCommandLifecycle(t.ctx);
		t.editor.setText("/loop replacement prompt");

		await t.controller.handleFollowUp();

		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "replacement prompt",
				streamingBehavior: "followUp",
				loopCommandPrompt: "replacement prompt",
			}),
			{ preserveDraft: true },
		);
		expect(delivered).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "replacement prompt",
				streamingBehavior: "followUp",
				loopCommandPrompt: "replacement prompt",
			}),
		);
		expect(t.ctx.loopPrompt).toBe("replacement prompt");
	});

	it.each([
		{ label: "streaming Enter", streaming: true, followUp: false, enabled: true, paused: false },
		{ label: "orphaned idle Enter", streaming: false, followUp: false, enabled: true, paused: true },
		{ label: "idle Ctrl+Enter without a waiter", streaming: false, followUp: true, enabled: true, paused: false },
		{ label: "first loop start", streaming: false, followUp: false, enabled: false, paused: false },
	] as const)(
		"restores prior loop state when $label delivery rejects",
		async ({ streaming, followUp, enabled, paused }) => {
			const limit = { kind: "iterations", initial: 4, remaining: 3 } as const;
			const t = createContext({
				loopModeEnabled: enabled,
				loopModePaused: paused,
				loopPrompt: enabled ? "original prompt" : undefined,
				loopLimit: enabled ? { ...limit } : undefined,
			});
			Object.defineProperty(t.session, "isStreaming", { configurable: true, value: streaming });
			const lifecycle = installLoopCommandLifecycle(t.ctx);
			const rejection = new Error("queue rejected");
			t.session.prompt.mockRejectedValueOnce(rejection);

			if (followUp) {
				t.editor.setText("/loop replacement prompt");
				await t.controller.handleFollowUp();
			} else {
				await t.submit("/loop replacement prompt");
			}

			expect(lifecycle.finishLoopCommandSubmission).toHaveBeenCalledTimes(1);
			expect(lifecycle.finishLoopCommandSubmission).toHaveBeenCalledWith("replacement prompt", rejection);
			expect(t.ctx.loopModeEnabled).toBe(enabled);
			expect(t.ctx.loopModePaused).toBe(paused);
			expect(t.ctx.loopPrompt).toBe(enabled ? "original prompt" : undefined);
			expect(t.ctx.loopLimit).toEqual(enabled ? limit : undefined);
		},
	);

	it("keeps ordinary idle Enter one-off while a paused loop retains its prompt", async () => {
		const delivered = vi.fn((_input: SubmittedUserInput) => {});
		const t = createContext({
			onInputCallback: delivered,
			loopModeEnabled: true,
			loopModePaused: true,
			loopPrompt: "original recurring prompt",
		});

		await t.submit("one-off follow-up");

		expect(t.fn.startPendingSubmission).toHaveBeenCalledWith(
			expect.objectContaining({ text: "one-off follow-up", streamingBehavior: "steer" }),
			{ clearEditor: false },
		);
		expect(delivered).toHaveBeenCalledWith(
			expect.objectContaining({ text: "one-off follow-up", streamingBehavior: "steer" }),
		);
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.ctx.loopPrompt).toBe("original recurring prompt");
		expect(t.ctx.loopModePaused).toBe(true);
	});

	it.each([
		{ state: "orphan-idle/running", streaming: false, paused: false },
		{ state: "orphan-idle/paused", streaming: false, paused: true },
		{ state: "streaming/running", streaming: true, paused: false },
		{ state: "streaming/paused", streaming: true, paused: true },
	])("keeps ordinary Enter one-off while the loop is $state", async ({ streaming, paused }) => {
		const t = createContext({
			loopModeEnabled: true,
			loopModePaused: paused,
			loopPrompt: "original recurring prompt",
		});
		Object.defineProperty(t.session, "isStreaming", { configurable: true, value: streaming });

		await t.submit("one-off follow-up");

		expect(t.session.prompt).toHaveBeenCalledWith(
			"one-off follow-up",
			expect.objectContaining({ streamingBehavior: "steer", images: undefined }),
		);
		expect(t.ctx.loopPrompt).toBe("original recurring prompt");
		expect(t.ctx.loopModePaused).toBe(paused);
	});

	it("starts an idle submit with no input waiter, forwarding images and counting them in the local signature", async () => {
		const t = createContext();
		await t.submit("do not lose me");
		expect(t.session.prompt).toHaveBeenCalledWith("do not lose me", {
			richText: ["do not lose me"],
			streamingBehavior: "steer",
			images: undefined,
		});
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.ctx.locallySubmittedUserSignatures.has("do not lose me\u00000")).toBe(true);
		expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalled();
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("do not lose me");

		const image = pngImage("abc");
		t.editor.pendingImages.push(image);
		await t.submit("look at this [Image #1]");
		expect(t.session.prompt).toHaveBeenLastCalledWith("look at this [Image #1]", {
			richText: ["look at this ", { type: "image", n: 1 }],
			streamingBehavior: "steer",
			images: [image],
		});
		expect(t.ctx.locallySubmittedUserSignatures.has("look at this [Image #1]\u00001")).toBe(true);
		expect(t.editor.pendingImages).toHaveLength(0);
	});

	it("reports a dispatch exception in the UI, preserves the draft and accepts the next Enter", async () => {
		const t = createContext();
		t.fn.flushPendingExecRuns.mockImplementationOnce(() => {
			throw new Error("Could not flush pending commands");
		});
		t.editor.setText("check my draft");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.editor.text()).toBe("check my draft");
		expect(t.ctx.showError).toHaveBeenCalledWith("Could not flush pending commands");
		expect(t.session.prompt).not.toHaveBeenCalled();

		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.editor.text()).toBe("");
	});

	it("starts a real idle session even when steer drain would be non-resumable", async () => {
		const tempDir = TempDir.createSync("pi-orphan-submit-");
		let session: AgentSession | undefined;
		let authStorage: AuthStorage | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected built-in anthropic model to exist");
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
			authStorage.keys.setRuntime("anthropic", "test-key");
			const messages = [{ role: "user" as const, content: "stale prompt", timestamp: Date.now() }];
			session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: Settings.isolated({}),
				modelRegistry: new ModelRegistry(authStorage),
			});
			const prompt = vi.spyOn(session.agent, "prompt").mockResolvedValue();
			const resume = vi.spyOn(session.agent, "continue").mockResolvedValue();
			const t = createContext({ session, viewSession: session, settings: session.settings });
			await t.submit("wake from orphan state");

			expect(prompt).toHaveBeenCalledTimes(1);
			expect(resume).not.toHaveBeenCalled();
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			await session?.dispose();
			authStorage?.close();
			tempDir.removeSync();
		}
	});

	it("restores text and images to the editor when prompt dispatch rejects", async () => {
		const t = createContext();
		const image = pngImage("abc");
		t.editor.pendingImages.push(image);
		t.session.prompt.mockRejectedValueOnce(new Error("queue exploded"));
		await t.submit("doomed message [Image #1]");

		expect(t.ctx.showError).toHaveBeenCalledWith("queue exploded");
		expect(t.editor.expandedText()).toBe(`doomed message <IMG id="1"/>`);
		expect(t.editor.pendingImages).toEqual([image]);
		// The signature must not leak for a message that never started.
		expect(t.ctx.locallySubmittedUserSignatures.has("doomed message [Image #1]\u00001")).toBe(false);
	});

	it("returns queued images to the pending-image buffer on queue restore", () => {
		const t = createContext();
		const image = pngImage("abc");
		t.session.clearQueue.mockReturnValue({
			steering: [{ text: "queued with image", images: [image] }],
			followUp: [],
		} as never);
		expect(t.controller.restoreQueuedMessagesToEditor()).toBe(1);
		expect(t.editor.expandedText()).toBe("queued with image");
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual([undefined]);
	});
});
