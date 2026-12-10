import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createState, registerHandlers } from "../packages/core/src/index";
import { writeFileSync, rmSync, mkdtempSync, mkdirSync } from "node:fs";
import path from "node:path";

let TEST_DIR: string;

describe("oculus integration test", () => {
	beforeEach(() => {
		// NOTE: deliberately NOT under os.tmpdir(): oculus excludes everything
		// beneath /tmp from all diagnostics (guard.isTmpPath), so fixtures there
		// would never be analyzed. Use a scratch dir inside the repo instead.
		TEST_DIR = mkdtempSync(path.join(process.cwd(), ".oculus-integration-"));
	});
	afterEach(() => {
		rmSync(TEST_DIR, { recursive: true, force: true });
	});

	it("drives the full lifecycle and produces a wrapped report", async () => {
		const handlers: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
		const capturedMessages: Array<{ role: string; content: string }> = [];
		const pi = {
			on: (name: string, fn: (e: unknown, c: unknown) => Promise<unknown>) => {
				handlers[name] = fn;
			},
			ui: { setStatus: () => {}, notify: () => {}, setWidget: () => {} },
		};

		const state = createState();
		registerHandlers(pi as any, state);

		// 1. session_start
		await handlers.session_start({}, {});

		// 2. tool_call — edit a file
		const srcDir = path.join(TEST_DIR, "src");
		mkdirSync(srcDir, { recursive: true });
		const filePath = path.join(srcDir, "bad.ts");
		writeFileSync(filePath, "const x = 1;\n");
		await handlers.tool_call(
			{ toolName: "edit", input: { path: filePath } },
			{},
		);

		// 3. tool_execution_end
		await handlers.tool_execution_end(
			{},
			{
				ui: { notify: (msg: string) => capturedMessages.push({ role: "system", content: msg }) },
				exec: async () => ({ stdout: "debugger;\nconsole.log('x');" }),
			},
		);

		// 4. turn_end
		await handlers.turn_end(
			{},
			{
				ui: { notify: () => {} },
				exec: async () => ({ stdout: "" }),
			},
		);

		// 5. context — should inject the report
		const result = (await handlers.context({
			messages: [] as Array<{ role: string; content: string }>,
		})) as { messages: Array<{ role: string; content: string }> };

		expect(result).toBeDefined();
		expect(result.messages.length).toBeGreaterThanOrEqual(1);
		const injected = result.messages[result.messages.length - 1];
		expect(injected.role).toBe("user");
		expect(injected.content).toMatch(/^<oculus-report>/);
		expect(injected.content).toMatch(/<\/oculus-report>$/);
		expect(injected.content).toContain("Active:");
	});

	it("omits the preamble on subsequent context events", async () => {
		const handlers: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
		const pi = {
			on: (name: string, fn: (e: unknown, c: unknown) => Promise<unknown>) => {
				handlers[name] = fn;
			},
			ui: { setStatus: () => {}, notify: () => {}, setWidget: () => {} },
		};

		const state = createState();
		registerHandlers(pi as any, state);
		await handlers.session_start({}, {});

		// First context event
		state.pendingReport = "## first";
		const first = (await handlers.context({ messages: [] })) as { messages: Array<{ role: string; content: string }> };
		expect(first.messages[0].content).toContain("Automated feedback from the oculus diagnostic layer");

		// Second context event
		state.pendingReport = "## second";
		const second = (await handlers.context({ messages: [] })) as { messages: Array<{ role: string; content: string }> };
		expect(second.messages[0].content).not.toContain("Automated feedback from the oculus diagnostic layer");
		expect(second.messages[0].content).toContain("## second");
	});

	for (const completion of ["notification", "wait"] as const) {
		it(`analyzes a shell edit only after a handed-off job finishes via ${completion}`, async () => {
			const handlers: Record<string, (e: any, c: any) => Promise<any>> = {};
			const pi = { on: (name: string, fn: (e: any, c: any) => Promise<any>) => { handlers[name] = fn; } };
			const state = createState();
			registerHandlers(pi as any, state);
			const ctx = { cwd: TEST_DIR, ui: { setStatus: () => {}, notify: () => {}, setWidget: () => {}, theme: { bg: (_: string, value: string) => value, fg: (_: string, value: string) => value } } };
			await handlers.session_start({}, ctx);

			const filePath = path.join(TEST_DIR, "late.ts");
			writeFileSync(filePath, "const value = 1;\n");
			const command = `sleep 10; echo 'debugger;' > '${filePath}'`;
			await handlers.tool_call({ toolCallId: "bash-1", toolName: "bash", input: { command } }, ctx);
			await handlers.tool_execution_end({ toolCallId: "bash-1", toolName: "bash", args: { command }, result: { details: { asyncJob: { id: "job-1" } } } }, ctx);
			await handlers.turn_end({}, ctx);
			expect(state.fileSnapshots.get(filePath)).toBe("const value = 1;\n");
			expect([...state.diagnostics.values()]).toHaveLength(0);

			writeFileSync(filePath, "debugger;\n");
			if (completion === "notification") {
				await handlers.message_start({ message: { role: "custom", customType: "async-tools:job-result", details: { jobId: "job-1" } } }, ctx);
			} else {
				await handlers.tool_execution_end({ toolName: "async_tools", result: { details: { asyncJobCompletion: { id: "job-1", state: "completed" } } } }, ctx);
			}
			const result = await handlers.context({ messages: [] }, ctx);
			expect(result.messages.at(-1).content).toContain("debugger");
			expect([...state.diagnostics.values()].some((record) => record.diagnostic.rule.includes("debugger"))).toBe(true);
			expect(state.fileSnapshots.has(filePath)).toBe(false);
		});
	}
});
