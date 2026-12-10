import { beforeAll, beforeEach, expect, test } from "bun:test";
import { type Cause, record } from "./events";
import { useJobs } from "./testdb";

const { sql, users } = useJobs("events");

beforeAll(async () => {
	await sql`ALTER TYPE event_kind ADD VALUE 'test'`;
});

beforeEach(async () => {
	await sql`DELETE FROM events`;
	await sql`UPDATE users SET event_cursor = 0`;
});

const add = (userId: string, cause: Cause | null = null) =>
	sql.begin((tx) => record(tx, { userId, kind: "test", subject: "7", cause }));

const cursors = async (userId: string) =>
	(
		await sql`SELECT cursor FROM events WHERE user_id = ${userId} ORDER BY cursor`
	).map((r: { cursor: string }) => r.cursor);

test("each user's cursors count from 1 on their own", async () => {
	for (const userId of [users.a, users.a, users.b, users.a]) await add(userId);
	expect(await cursors(users.a)).toEqual(["1", "2", "3"]);
	expect(await cursors(users.b)).toEqual(["1"]);
});

test("a rolled-back change leaves no event and no cursor used", async () => {
	await expect(
		sql.begin(async (tx) => {
			await record(tx, {
				userId: users.a,
				kind: "test",
				subject: "7",
				cause: null,
			});
			throw new Error("change failed");
		}),
	).rejects.toThrow("change failed");
	expect(await add(users.a)).toBe("1");
	expect(await cursors(users.a)).toEqual(["1"]);
});

test("a second change of the user waits for the first to commit and takes the next cursor", async () => {
	let open = () => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	let entered = () => {};
	const inside = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const first = sql.begin(async (tx) => {
		const cursor = await record(tx, {
			userId: users.a,
			kind: "test",
			subject: "7",
			cause: null,
		});
		entered();
		await gate;
		return cursor;
	});
	await inside;
	const second = add(users.a);
	// Wait until the second is queued behind the first's lock on the users row
	while (
		(
			await sql`SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`
		).length === 0
	)
		await Bun.sleep(5);
	expect(await cursors(users.a)).toEqual([]);
	open();
	expect([await first, await second]).toEqual(["1", "2"]);
});

test("a change with no cause is hop 0, and one made by a run is one hop past where the run started", async () => {
	await add(users.a);
	await add(users.a, { run: "42", hop: 2 });
	expect(
		await sql`SELECT cause, hop FROM events WHERE user_id = ${users.a} ORDER BY cursor`,
	).toEqual([
		{ cause: null, hop: 0 },
		{ cause: "42", hop: 3 },
	]);
});
