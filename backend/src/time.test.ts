import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ScheduledTimeSchema, ScheduleSchema } from "./gen/api/v1/time_pb";
import { enqueue, settle } from "./jobs";
import { Refused } from "./rpc";
import { useJobs } from "./testdb";
import { instant, jitterSeconds, next } from "./time";

const { sql, users } = useJobs("time");

const wall = ([year, month, day, hour, minute]: number[], zone: string) =>
	create(ScheduledTimeSchema, {
		at: {
			case: "wall",
			value: { year, month, day, hour, minute, zone },
		},
	});
const unix = (seconds: bigint) =>
	create(ScheduledTimeSchema, { at: { case: "unixSeconds", value: seconds } });

// New York springs forward at 02:00 on 8 March 2026 and falls back at 02:00 on 1 November 2026
const converted: [string, ReturnType<typeof wall>, string][] = [
	["a UTC instant", unix(1_780_000_000n), "2026-05-28T20:26:40.000Z"],
	[
		"standard time",
		wall([2026, 1, 15, 8, 0], "America/New_York"),
		"2026-01-15T13:00:00.000Z",
	],
	[
		"daylight time",
		wall([2026, 7, 15, 8, 0], "America/New_York"),
		"2026-07-15T12:00:00.000Z",
	],
	[
		"the minute before the gap",
		wall([2026, 3, 8, 1, 59], "America/New_York"),
		"2026-03-08T06:59:00.000Z",
	],
	[
		"inside the gap, moved forward by it",
		wall([2026, 3, 8, 2, 30], "America/New_York"),
		"2026-03-08T07:30:00.000Z",
	],
	[
		"the first minute after the gap",
		wall([2026, 3, 8, 3, 0], "America/New_York"),
		"2026-03-08T07:00:00.000Z",
	],
	[
		"inside the overlap, the later",
		wall([2026, 11, 1, 1, 30], "America/New_York"),
		"2026-11-01T06:30:00.000Z",
	],
	[
		"just after the overlap",
		wall([2026, 11, 1, 2, 0], "America/New_York"),
		"2026-11-01T07:00:00.000Z",
	],
	[
		"a southern zone's overlap",
		wall([2026, 4, 5, 2, 30], "Australia/Sydney"),
		"2026-04-04T16:30:00.000Z",
	],
	[
		"a half hour zone",
		wall([2026, 6, 1, 9, 0], "Asia/Kolkata"),
		"2026-06-01T03:30:00.000Z",
	],
];

test("a scheduled time becomes its UTC instant", async () => {
	for (const [, time, utc] of converted)
		expect((await instant(sql, time)).toISOString()).toBe(utc);
});

const refused: [string, ReturnType<typeof wall>][] = [
	["an unknown zone", wall([2026, 6, 1, 9, 0], "Nowhere/Town")],
	["a day the month lacks", wall([2026, 2, 30, 9, 0], "UTC")],
	["month 13", wall([2026, 13, 1, 9, 0], "UTC")],
	["minute 60", wall([2026, 6, 1, 9, 60], "UTC")],
	["an instant past the range", unix(9_000_000_000_000_000n)],
];

test("a time that does not exist is refused as a bad request", async () => {
	for (const [, time] of refused) {
		const error = await instant(sql, time).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Refused);
		expect((error as Refused).status).toBe(400);
	}
});

test("a job enqueued at an instant is stored at that instant", async () => {
	const at = await instant(sql, wall([2026, 3, 8, 2, 30], "America/New_York"));
	const id = await enqueue(sql, {
		userId: users.a,
		kind: "test",
		payload: new Uint8Array(),
		due: { at },
	});
	const [row] = await sql`SELECT due_at FROM jobs WHERE id = ${id}`;
	expect(row.due_at.toISOString()).toBe("2026-03-08T07:30:00.000Z");
});

const every = (seconds: number) =>
	create(ScheduleSchema, {
		every: { case: "intervalSeconds", value: seconds },
	});
const clock = (
	kind: "daily" | "weekdays",
	[hour, minute]: number[],
	zone: string,
) =>
	create(ScheduleSchema, {
		every: { case: kind, value: { hour, minute, zone } },
	});

// Same New York changes as above; 6 March 2026 is a Friday. Slots are listed without the seed's jitter
const SEED = "agent-1";
const runs: [string, ReturnType<typeof every>, string, string][] = [
	[
		"the shortest interval allowed",
		every(900),
		"2026-01-15T13:00:00Z",
		"2026-01-15T13:15:00.000Z",
	],
	[
		"every 15 minutes",
		every(900),
		"2026-01-15T13:00:00Z",
		"2026-01-15T13:15:00.000Z",
	],
	[
		"every hour",
		every(3600),
		"2026-01-15T13:20:00Z",
		"2026-01-15T14:20:00.000Z",
	],
	[
		"an interval across spring forward stays exact seconds",
		every(3600),
		"2026-03-08T06:30:00Z",
		"2026-03-08T07:30:00.000Z",
	],
	[
		"daily, before the day's slot",
		clock("daily", [8, 0], "America/New_York"),
		"2026-01-15T12:00:00Z",
		"2026-01-15T13:00:00.000Z",
	],
	[
		"daily, past the day's run, is the next day",
		clock("daily", [8, 0], "America/New_York"),
		"2026-01-15T13:10:00Z",
		"2026-01-16T13:00:00.000Z",
	],
	[
		"daily, across spring forward, keeps the clock time",
		clock("daily", [8, 0], "America/New_York"),
		"2026-03-07T13:10:00Z",
		"2026-03-08T12:00:00.000Z",
	],
	[
		"daily, across fall back, keeps the clock time",
		clock("daily", [8, 0], "America/New_York"),
		"2026-10-31T12:10:00Z",
		"2026-11-01T13:00:00.000Z",
	],
	[
		"daily, inside the gap, moved forward by it",
		clock("daily", [2, 30], "America/New_York"),
		"2026-03-08T00:00:00Z",
		"2026-03-08T07:30:00.000Z",
	],
	[
		"daily, inside the overlap, the later",
		clock("daily", [1, 30], "America/New_York"),
		"2026-11-01T04:00:00Z",
		"2026-11-01T06:30:00.000Z",
	],
	[
		"daily, after the first of the overlap, still that day's one run",
		clock("daily", [1, 30], "America/New_York"),
		"2026-11-01T05:30:00Z",
		"2026-11-01T06:30:00.000Z",
	],
	[
		"daily, past the overlap's run, the next day",
		clock("daily", [1, 30], "America/New_York"),
		"2026-11-01T06:40:00Z",
		"2026-11-02T06:30:00.000Z",
	],
	[
		"weekdays, on a weekday before the slot",
		clock("weekdays", [9, 0], "America/New_York"),
		"2026-03-05T13:00:00Z",
		"2026-03-05T14:00:00.000Z",
	],
	[
		"weekdays, Friday after the slot, is Monday across spring forward",
		clock("weekdays", [9, 0], "America/New_York"),
		"2026-03-06T15:00:00Z",
		"2026-03-09T13:00:00.000Z",
	],
	[
		"weekdays, Saturday, is Monday",
		clock("weekdays", [9, 0], "America/New_York"),
		"2026-03-07T15:00:00Z",
		"2026-03-09T13:00:00.000Z",
	],
	[
		"weekdays, by the local day where it is already Monday",
		clock("weekdays", [9, 0], "Pacific/Auckland"),
		"2026-03-08T19:00:00Z",
		"2026-03-08T20:00:00.000Z",
	],
	[
		"daily, a southern zone's overlap, the later",
		clock("daily", [2, 30], "Australia/Sydney"),
		"2026-04-04T14:00:00Z",
		"2026-04-04T16:30:00.000Z",
	],
];

test("a schedule's next run is its first slot after an instant", async () => {
	for (const [name, schedule, after, utc] of runs)
		expect([
			name,
			new Date(
				(await next(sql, schedule, new Date(after), SEED)).getTime() -
					jitterSeconds(schedule, SEED) * 1000,
			).toISOString(),
		]).toEqual([name, utc]);
});

test("a schedule with a time or zone that does not exist is refused as a bad request", async () => {
	for (const schedule of [
		clock("daily", [8, 0], "Nowhere/Town"),
		clock("weekdays", [9, 60], "UTC"),
		every(899),
	]) {
		const error = await next(
			sql,
			schedule,
			new Date("2026-01-15T12:00:00Z"),
			SEED,
		).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Refused);
		expect((error as Refused).status).toBe(400);
	}
});

const seeds = Array.from({ length: 500 }, (_, i) => `agent-${i}`);

test("jitter is fixed per seed and within 10% of the interval, at most 300 seconds", () => {
	for (const [schedule, range] of [
		[every(900), 90],
		[every(3600), 300],
		[clock("daily", [8, 0], "UTC"), 300],
	] as const) {
		const delays = seeds.map((seed) => jitterSeconds(schedule, seed));
		for (const delay of delays) {
			expect(delay).toBeGreaterThanOrEqual(0);
			expect(delay).toBeLessThan(range);
		}
		expect(seeds.map((seed) => jitterSeconds(schedule, seed))).toEqual(delays);
		expect(new Set(delays).size).toBeGreaterThan(1);
	}
});

test("a time between a slot and its jitter still gets that slot's run", async () => {
	const schedule = clock("daily", [8, 0], "UTC");
	const seed = seeds.find((s) => jitterSeconds(schedule, s) > 1) ?? "";
	const run = await next(sql, schedule, new Date("2026-01-15T08:00:01Z"), seed);
	expect(run.getTime()).toBe(
		Date.parse("2026-01-15T08:00:00Z") + jitterSeconds(schedule, seed) * 1000,
	);
});

// Down from Sunday 11 January to Wednesday 14 January 2026, 10:07 UTC
const DOWN = new Date("2026-01-11T10:07:00Z");
const UP = new Date("2026-01-14T10:07:00Z");
const missed: [ReturnType<typeof every>, number][] = [
	[every(900), 900],
	[every(3600), 3600],
	[clock("daily", [8, 0], "America/New_York"), 86_400],
	[clock("weekdays", [9, 0], "America/New_York"), 86_400],
];

test("after downtime a schedule runs once, then from its restart, not once per missed slot", async () => {
	for (const [schedule, period] of missed) {
		// Counting from the overdue job's due time would land in the past and run again at once
		expect((await next(sql, schedule, DOWN, SEED)).getTime()).toBeLessThan(
			UP.getTime(),
		);
		const run = (await next(sql, schedule, UP, SEED)).getTime();
		expect(run).toBeGreaterThan(UP.getTime());
		expect(run - jitterSeconds(schedule, SEED) * 1000).toBeLessThanOrEqual(
			UP.getTime() + period * 1000,
		);
	}
});

test("a run that outlasts its next slots repeats once, at the first slot after it finishes", async () => {
	for (const [schedule] of missed) {
		// Claimed three days ago and still going, so every slot since came due during the run
		const id = await enqueue(sql, {
			userId: users.a,
			kind: "test",
			payload: new Uint8Array(),
			due: { inSeconds: -3 * 86_400 },
		});
		await sql`UPDATE jobs SET status = 'running', attempt = 1, lease_until = now() + interval '1 hour'
			WHERE id = ${id}`;
		// One transaction, so its now() is the finish
		await sql.begin(async (tx) => {
			const due = { schedule, seed: SEED };
			expect(
				await settle(
					tx,
					{ log: false },
					{ id, attempt: 1 },
					{ status: "scheduled" },
					{ due },
				),
			).toBe(true);
			const fresh = await enqueue(tx, {
				userId: users.a,
				kind: "test",
				payload: new Uint8Array(),
				due,
			});
			const [{ now }] = await tx`SELECT now()`;
			const slot = await next(tx, schedule, now, SEED);
			expect(slot.getTime()).toBeGreaterThan(now.getTime());
			expect(
				await tx`SELECT id, status, due_at FROM jobs WHERE id IN (${id}, ${fresh}) ORDER BY id`,
			).toEqual([
				{ id, status: "scheduled", due_at: slot },
				{ id: fresh, status: "scheduled", due_at: slot },
			]);
		});
	}
});
