import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import { closeAllAutoresearchStorages, openAutoresearchStorage } from "@oh-my-pi/pi-coding-agent/autoresearch/storage";
import type {
	AgentEndEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionStartEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";

interface SentMessage {
	message: unknown;
	options: unknown;
}

/** Registers the autoresearch extension against a stub API and starts its session in `cwd`. */
async function startedExtension(cwd: string, pendingMessages: string[] = []) {
	const handlers: Record<string, ExtensionHandler<unknown, unknown>> = {};
	const activeTools: string[] = [];
	const sentMessages: SentMessage[] = [];
	const noop = () => {};
	createAutoresearchExtension({
		appendEntry: noop,
		exec: async () => ({ code: 0, stderr: "", stdout: "" }),
		on: (event: string, handler: ExtensionHandler<unknown, unknown>) => {
			handlers[event] = handler;
		},
		registerCommand: noop,
		registerShortcut: noop,
		registerTool: noop,
		getActiveTools: () => [...activeTools],
		setActiveTools: async (names: string[]) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
		sendUserMessage: noop,
		sendMessage: (message: unknown, options: unknown) => {
			sentMessages.push({ message, options });
		},
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		hasUI: false,
		hasPendingMessages: () => pendingMessages.length > 0,
		sessionManager: {
			getSessionId: () => "session-bas-test",
			getBranchAsync: async () => [
				{
					type: "custom",
					customType: "autoresearch-control",
					id: "ctrl-1",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					data: { mode: "on", goal: "speed up the thing" },
				},
			],
		},
	} as unknown as ExtensionContext;
	const sessionStart = handlers.session_start as ExtensionHandler<SessionStartEvent> | undefined;
	if (!sessionStart) throw new Error("autoresearch must register session_start");
	await sessionStart({ type: "session_start" } as SessionStartEvent, ctx);
	return { ctx, handlers, sentMessages };
}

/** Starts the extension in `cwd` and returns a runner for its `before_agent_start` handler. */
async function startedHandler(cwd: string) {
	const { ctx, handlers } = await startedExtension(cwd);
	const beforeAgentStart = handlers.before_agent_start as
		| ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>
		| undefined;
	if (!beforeAgentStart) throw new Error("autoresearch must register before_agent_start");
	return async (systemPrompt: string[] | undefined) => {
		const event = { type: "before_agent_start", reason: "prompt", prompt: "kick off", systemPrompt };
		const result = (await beforeAgentStart(event as BeforeAgentStartEvent, ctx)) as BeforeAgentStartEventResult;
		return result.systemPrompt as string[];
	};
}

function mockAutoresearchBranch(cwd: string): void {
	const gitDir = `${cwd}/.git`;
	vi.spyOn(vcs, "git").mockReturnValue({ currentBranch: async () => "autoresearch/test" } as unknown as VcsGitRepo);
	vi.spyOn(vcs, "gitInfo").mockReturnValue({
		commonDir: gitDir,
		gitDir,
		gitEntryPath: gitDir,
		headPath: `${gitDir}/HEAD`,
		isReftable: false,
		repoRoot: cwd,
	});
}

describe("autoresearch before_agent_start handler", () => {
	let dbDir: TempDir;
	let cwdDir: TempDir;

	beforeEach(() => {
		dbDir = TempDir.createSync("pi-autoresearch-bas-test-");
		process.env.OMP_AUTORESEARCH_DB_DIR = dbDir.path();
		cwdDir = TempDir.createSync("pi-autoresearch-bas-cwd-");
		mockAutoresearchBranch(cwdDir.path());
	});

	afterEach(() => {
		delete process.env.OMP_AUTORESEARCH_DB_DIR;
		closeAllAutoresearchStorages();
		cwdDir.removeSync();
		dbDir.removeSync();
		vi.restoreAllMocks();
	});

	// #3665: an unset upstream system prompt crashed with `event.systemPrompt.join is not a function`.
	it("renders the autoresearch block without an upstream system prompt (issue #3665)", async () => {
		const blocks = await (await startedHandler(cwdDir.path()))(undefined);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toContain("Autoresearch Mode");
	});

	it("joins upstream system prompt blocks into the rendered base prompt", async () => {
		const [rendered] = await (await startedHandler(cwdDir.path()))(["alpha block", "beta block"]);
		expect(rendered?.startsWith("alpha block\n\nbeta block")).toBe(true);
	});
});

describe("autoresearch agent_end handler", () => {
	let dbDir: TempDir;
	let cwdDir: TempDir;

	beforeEach(() => {
		dbDir = TempDir.createSync("pi-autoresearch-agent-end-test-");
		process.env.OMP_AUTORESEARCH_DB_DIR = dbDir.path();
		cwdDir = TempDir.createSync("pi-autoresearch-agent-end-cwd-");
		mockAutoresearchBranch(cwdDir.path());
		// agent_end finds the active session through the repository's branch label.
		const root = cwdDir.path();
		vi.spyOn(vcs, "repo").mockReturnValue({
			root: () => root,
			label: async () => "autoresearch/test",
		} as unknown as VcsRepo);
	});

	afterEach(() => {
		delete process.env.OMP_AUTORESEARCH_DB_DIR;
		closeAllAutoresearchStorages();
		cwdDir.removeSync();
		dbDir.removeSync();
		vi.restoreAllMocks();
	});

	it("queues one hidden continuation alongside unrelated pending messages", async () => {
		const storage = await openAutoresearchStorage(cwdDir.path());
		const session = storage.openSession({
			name: "speed",
			goal: "speed up the thing",
			primaryMetric: "runtime_ms",
			metricUnit: "ms",
			direction: "lower",
			preferredCommand: "bun run bench",
			branch: "autoresearch/test",
			baselineCommit: "abc1234",
			maxIterations: null,
			scopePaths: [],
			offLimits: [],
			constraints: [],
			secondaryMetrics: [],
		});
		const run = storage.insertRun({
			sessionId: session.id,
			segment: 0,
			command: "bun run bench",
			logPath: "/tmp/run.log",
			preRunDirtyPaths: [],
			startedAt: 1,
		});
		storage.markRunCompleted({
			runId: run.id,
			completedAt: 2,
			durationMs: 1,
			exitCode: 0,
			timedOut: false,
			parsedPrimary: 100,
			parsedMetrics: { runtime_ms: 100 },
			parsedAsi: null,
		});

		const pendingMessages = ["unrelated queued user work"];
		const { ctx, handlers, sentMessages } = await startedExtension(cwdDir.path(), pendingMessages);
		const agentEnd = handlers.agent_end as ExtensionHandler<AgentEndEvent> | undefined;
		if (!agentEnd) throw new Error("autoresearch must register agent_end");

		const event = { type: "agent_end", messages: [] } as unknown as AgentEndEvent;
		await agentEnd(event, ctx);
		await agentEnd(event, ctx);

		expect(sentMessages).toEqual([
			{
				message: expect.objectContaining({
					customType: "autoresearch-resume",
					display: false,
					attribution: "agent",
				}),
				options: { deliverAs: "nextTurn", triggerTurn: true },
			},
		]);
		expect(pendingMessages).toEqual(["unrelated queued user work"]);
	});
});
