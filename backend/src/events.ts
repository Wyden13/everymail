import type { TransactionSQL } from "bun";

/** The agent run whose action made a change, and the hop that run started at. */
export type Cause = { run: string; hop: number };

/** Records one change as the user's next event and returns its cursor. The only writer of events: it takes the
 * transaction of the change itself, never the pool, so the event commits or rolls back with it. A null cause
 * means the user or a provider made the change. */
export async function record(
	tx: TransactionSQL,
	event: { userId: string; kind: string; subject: string; cause: Cause | null },
): Promise<string> {
	const [row] = await tx`
		WITH next AS (
			UPDATE users SET event_cursor = event_cursor + 1 WHERE id = ${event.userId}
			RETURNING event_cursor
		)
		INSERT INTO events (user_id, cursor, kind, subject, cause, hop)
		SELECT ${event.userId}, event_cursor, ${event.kind}::event_kind, ${event.subject},
			${event.cause?.run ?? null}, ${event.cause ? event.cause.hop + 1 : 0}
		FROM next
		RETURNING cursor`;
	return row.cursor;
}
