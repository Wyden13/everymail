import {
	type DescMessage,
	fromBinary,
	type MessageShape,
	toBinary,
} from "@bufbuild/protobuf";
import type { SQL } from "bun";

/** How a call ended: completed with the provider's answer, or failed with its refusal. */
export type Ended<T> = { status: "completed" | "failed"; result: T };

/** What a ledgered call came to. uncertain: a pending row from an earlier attempt that never ended, so the call
 * may or may not have happened; the caller decides, never by calling blindly (a send looks for its Message-ID in Sent). */
export type Effect<T> = Ended<T> | { status: "uncertain" };

/** Runs one side effect at most once per user and key: the pending row commits before the call and the ended row
 * after it. A replayed key returns what is recorded without calling. A call that throws leaves the row pending, so
 * an exception means "don't know", never failed. It commits each write itself, so it takes the pool, never a transaction. */
export async function effect<Desc extends DescMessage>(
	sql: SQL,
	userId: string,
	key: string,
	schema: Desc,
	call: () => Promise<Ended<MessageShape<Desc>>>,
): Promise<Effect<MessageShape<Desc>>> {
	const [inserted] = await sql`
		INSERT INTO ledger (user_id, key, status) VALUES (${userId}, ${key}, 'pending')
		ON CONFLICT DO NOTHING RETURNING 1`;
	if (!inserted) {
		const [row] = await sql`
			SELECT status, result FROM ledger WHERE user_id = ${userId} AND key = ${key}`;
		return row.status === "pending"
			? { status: "uncertain" }
			: { status: row.status, result: fromBinary(schema, row.result) };
	}
	const ended = await call();
	await sql`
		UPDATE ledger
		SET status = ${ended.status}::side_effect_status, result = ${toBinary(schema, ended.result)}
		WHERE user_id = ${userId} AND key = ${key}`;
	return ended;
}
