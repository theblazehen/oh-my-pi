import * as path from "node:path";
import { directoryExists, filterChildShellEnv, getAgentDir } from "@oh-my-pi/pi-utils";
import { CliUsageError, Command } from "@oh-my-pi/pi-utils/cli";
import { sessionsHelp as commandHelp } from "../cli/command-help";
import { selectSession } from "../cli/session-picker";
import { KeybindingsManager } from "../config/keybindings/keybindings";
import { HistoryStorage } from "../session/history-storage";
import { readFamilyTree, type SessionInfo } from "../session/session-listing";
import { SessionManager } from "../session/session-manager";
import { loadPinnedSessionIds, setSessionPinned } from "../session/session-pins";
import { FileSessionStorage } from "../session/session-storage";
import { resolveWorkerSpawnCmd, workerEnvFromParent } from "../subprocess/worker-client";
import { ensureTheme } from "../ui/theme/service";

/** Open the native session picker with the same capabilities as `omp --resume`, across every project. */
function pickSession(allSessions: SessionInfo[]): Promise<SessionInfo | null> {
	const storage = new FileSessionStorage();
	// The picker runs before any agent loads the user's keymap, and its pin keys are remappable.
	KeybindingsManager.create();
	return selectSession(
		allSessions,
		{ title: "Sessions", scopeLabel: false, showCwd: true, allowGlobalScope: false },
		{
			loadPinnedIds: loadPinnedSessionIds,
			loadHistoryMatcher: () => {
				const history = HistoryStorage.open();
				return (query, sessionIds) => history.matchingSessionExcerpts(query, 200, sessionIds);
			},
			deleteSession: async session => {
				await storage.deleteSessionWithArtifacts(session.path);
				return true;
			},
			renameSession: (session, title) =>
				SessionManager.renameSessionTitle(session.path, title, { cwd: session.cwd }),
			setSessionPinned: (session, pinned) => setSessionPinned(session.id, pinned),
			loadFamilyTree: paths => readFamilyTree(paths, storage),
		},
	);
}

/** Browse before launching an agent, so its project is known before initialization. */
export default class Sessions extends Command {
	static description = commandHelp.description;
	static examples = ["omp sessions"];

	async run(): Promise<void> {
		const { argv } = await this.parse(Sessions);
		if (argv.length > 0) {
			throw new CliUsageError("The sessions browser does not accept positional arguments");
		}
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			throw new CliUsageError("The sessions browser requires an interactive terminal");
		}

		const sourceCwd = process.cwd();
		const agentDirOverride = process.env.PI_CODING_AGENT_DIR ? getAgentDir() : undefined;
		const allSessions = await SessionManager.listAll();
		if (allSessions.length === 0) {
			process.stdout.write("No sessions found\n");
			return;
		}
		ensureTheme();
		const selected = await pickSession(allSessions);
		// selectSession stops the TUI and restores the terminal before resolving.
		if (!selected) process.exit(0);
		if (!selected.cwd || !(await directoryExists(selected.cwd))) {
			throw new CliUsageError(
				`Cannot resume session ${selected.id}: its project directory is unavailable (${selected.cwd || "not recorded"}). Restore the directory or move the session explicitly before resuming.`,
			);
		}

		// Reuse the CLI's compiled/source-host resolver, but anchor its relative
		// source entry (`[bun, entry, "launch"]`) before switching the child's cwd
		// to the selected project. Compiled launches carry no entry to anchor.
		const invocation = resolveWorkerSpawnCmd("launch");
		if (invocation.cwd && invocation.cmd.length > 2) {
			invocation.cmd[1] = path.resolve(invocation.cwd, invocation.cmd[1]!);
		}
		// Drop source-project dotenv values, but retain the browser's explicitly
		// selected agent storage even when its override was a relative path.
		const childEnv = filterChildShellEnv(workerEnvFromParent(), sourceCwd);
		if (agentDirOverride) childEnv.PI_CODING_AGENT_DIR = agentDirOverride;
		const child = Bun.spawn([...invocation.cmd, "--resume", path.resolve(sourceCwd, selected.path)], {
			cwd: selected.cwd,
			env: childEnv,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
		const onInterrupt = () => child.kill("SIGINT");
		const onTerminate = () => child.kill("SIGTERM");
		const onHangup = () => child.kill("SIGHUP");
		const onExit = () => child.kill("SIGTERM");
		process.on("SIGINT", onInterrupt);
		process.on("SIGTERM", onTerminate);
		process.on("SIGHUP", onHangup);
		process.on("exit", onExit);
		let exitCode: number;
		try {
			exitCode = await child.exited;
		} finally {
			process.off("SIGINT", onInterrupt);
			process.off("SIGTERM", onTerminate);
			process.off("SIGHUP", onHangup);
			process.off("exit", onExit);
		}
		if (child.signalCode) {
			process.kill(process.pid, child.signalCode);
			return;
		}
		process.exit(exitCode);
	}
}
