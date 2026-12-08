import { afterEach, beforeEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { createExecutor, type Executor } from "./executor";
import type { Job, Lane } from "./job";
import { effect } from "./ledger";
import { testLane, useJobs } from "./testdb";

const { sql, users, add } = useJobs("ledger");

beforeEach(async () => {
	await sql`DELETE FROM ledger`;
});

/** A side effect that ends as `status` and counts its calls; its result is the key it ran under, or `value`.
 * `before` runs inside the call first, so a test can look at the ledger mid-call or hold the call on a gate. */
function ledgered(
	status: "completed" | "failed" | "throws",
	{ value, before }: { value?: string; before?: () => Promise<unknown> } = {},
) {
	let calls = 0;
	const run = (userId: string, key: string) =>
		effect(sql, userId, key, StringValueSchema, async () => {
			calls++;
			await before?.();
			if (status === "throws") throw new Error("connection reset");
			return {
				status,
				result: create(StringValueSchema, { value: value ?? key }),
			};
		});
	return { run, calls: () => calls };
}

const row = async (userId: string, key: string) =>
	sql`SELECT status, result FROM ledger WHERE user_id = ${userId} AND key = ${key}`;

for (const status of ["completed", "failed"] as const)
	test(`a ${status} call is recorded and replays without calling`, async () => {
		const { run, calls } = ledgered(status);
		for (const _ of [1, 2])
			expect(await run(users.a, status)).toMatchObject({
				status,
				result: { value: status },
			});
		expect(calls()).toBe(1);
		expect(
			(await row(users.a, status)).map((r: { status: string }) => r.status),
		).toEqual([status]);
	});

test("each key of one user calls once", async () => {
	const { run, calls } = ledgered("completed");
	for (const key of ["one", "two", "one", "two"]) await run(users.a, key);
	expect(calls()).toBe(2);
});

test("a call that throws stays pending and replays as uncertain without calling", async () => {
	const { run, calls } = ledgered("throws");
	await expect(run(users.a, "lost")).rejects.toThrow("connection reset");
	expect(await row(users.a, "lost")).toEqual([
		{ status: "pending", result: null },
	]);
	expect(await run(users.a, "lost")).toEqual({ status: "uncertain" });
	expect(calls()).toBe(1);
});

test("no pending row, no call", async () => {
	const { run, calls } = ledgered("completed");
	await expect(run("999999999", "orphan")).rejects.toThrow();
	expect(calls()).toBe(0);
});

test("the pending row is committed before the call", async () => {
	let seen: unknown;
	const { run } = ledgered("completed", {
		before: async () => {
			seen = await row(users.a, "early");
		},
	});
	await run(users.a, "early");
	expect(seen).toEqual([{ status: "pending", result: null }]);
});

test("a second attempt while the first is mid-call is uncertain and does not call", async () => {
	let open = () => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	let entered = () => {};
	const inside = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const { run, calls } = ledgered("completed", {
		before: () => {
			entered();
			return gate;
		},
	});
	const first = run(users.a, "twice");
	await inside;
	expect(await run(users.a, "twice")).toEqual({ status: "uncertain" });
	open();
	expect((await first).status).toBe("completed");
	expect((await run(users.a, "twice")).status).toBe("completed");
	expect(calls()).toBe(1);
});

test("an empty result is recorded as empty bytes and replays as completed", async () => {
	const { run, calls } = ledgered("completed", { value: "" });
	await run(users.a, "empty");
	expect(await row(users.a, "empty")).toEqual([
		{ status: "completed", result: new Uint8Array() },
	]);
	expect(await run(users.a, "empty")).toMatchObject({
		status: "completed",
		result: { value: "" },
	});
	expect(calls()).toBe(1);
});

test("a key belongs to its user", async () => {
	const { run, calls } = ledgered("completed");
	await run(users.a, "shared");
	await run(users.b, "shared");
	expect(calls()).toBe(2);
});

let executor: Executor | undefined;

afterEach(async () => {
	executor?.stop();
	executor = undefined;
	// Attempts still settling after the stop would race the next test's cleanup
	while ((await sql`SELECT 1 FROM jobs WHERE status = 'running'`).length > 0)
		await Bun.sleep(5);
});

/** Runs one job under the executor, retried at once after a failure, until `settled` holds of its row. */
async function runJob(
	run: Lane["run"],
	settled: (rows: { status: string }[]) => boolean,
) {
	const id = await add();
	executor = createExecutor(
		sql,
		{
			test: {
				...testLane,
				retry: { maxAttempts: 2, baseSeconds: 0, capSeconds: 0 },
				run,
			},
		},
		1,
	);
	for (;;) {
		const rows = await sql`SELECT status FROM jobs WHERE id = ${id}`;
		if (settled(rows)) return rows;
		await Bun.sleep(5);
	}
}

const key = (job: Job) => `job-${job.id}`;

test("a job that crashes after its call replays the recorded result on retry and succeeds", async () => {
	const { run, calls } = ledgered("completed", { value: "sent" });
	const seen: string[] = [];
	await runJob(
		async (job) => {
			const ended = await run(job.userId, key(job));
			seen.push(
				ended.status === "uncertain" ? "uncertain" : ended.result.value,
			);
			if (job.attempt === 1) throw new Error("crashed after the call");
			return "succeed";
		},
		(rows) => rows.length === 0,
	);
	expect(seen).toEqual(["sent", "sent"]);
	expect(calls()).toBe(1);
});

test("a job whose call threw waits for approval on retry instead of calling again", async () => {
	const { run, calls } = ledgered("throws");
	const rows = await runJob(
		async (job) =>
			(await run(job.userId, key(job))).status === "uncertain"
				? "await_approval"
				: "succeed",
		(rows) => rows[0]?.status === "waiting_for_approval",
	);
	expect(rows).toEqual([{ status: "waiting_for_approval" }]);
	expect(calls()).toBe(1);
});
