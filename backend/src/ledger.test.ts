import { beforeEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { StringValueSchema } from "@bufbuild/protobuf/wkt";
import { effect } from "./ledger";
import { useJobs } from "./testdb";

const { sql, users } = useJobs("ledger");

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
