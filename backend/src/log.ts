import { SQL } from "bun";
import type { Provider } from "./oidc";

/** An id as Bun returns a BIGINT column: digits only, so free text does not type-check. */
export type Id = `${bigint}`;

declare const fromError: unique symbol;

/** What may be said of a caught error: its class and, from Postgres, its SQLSTATE. Never its message, which can
 * quote data. Only `errorKind` makes one, so no other string fits. */
export type ErrorKind = string & { readonly [fromError]: true };

export function errorKind(error: unknown): ErrorKind {
	const name = error instanceof Error ? error.constructor.name : "thrown";
	const state = error instanceof SQL.PostgresError ? error.errno : undefined;
	return (
		typeof state === "string" && /^[0-9A-Z]{5}$/.test(state)
			? `${name}:${state}`
			: name
	) as ErrorKind;
}

/** Every entry the Backend logs, with its fields. A field is an id, a number (a duration in seconds, a count), a
 * closed enum or an error's kind, never a string: mail content, prompts and tokens cannot reach the journal. */
type Fields = {
	listening: { port: number };
	job_attempt_failed: {
		job: Id;
		attempt: number;
		reason: "timed_out" | "threw";
		error: ErrorKind;
	};
	job_not_recorded: { job: Id; error: ErrorKind };
	executor_pass_failed: { error: ErrorKind };
	page_failed: { error: ErrorKind };
	rpc_failed: { stage: "authorize" | "call"; error: ErrorKind };
	sign_in_rejected: { provider: Provider };
	sign_in_failed: { provider: Provider; error: ErrorKind };
};

export type LogKind = keyof Fields;

/** Syslog priorities, read by systemd from the line prefix. */
const PRIORITY = { err: 3, info: 6 } as const;

const LEVEL = {
	listening: "info",
	job_attempt_failed: "err",
	job_not_recorded: "err",
	executor_pass_failed: "err",
	page_failed: "err",
	rpc_failed: "err",
	sign_in_rejected: "err",
	sign_in_failed: "err",
} as const satisfies Record<LogKind, keyof typeof PRIORITY>;

export const line = <K extends LogKind>(kind: K, fields: Fields[K]) =>
	[
		`<${PRIORITY[LEVEL[kind]]}>${kind}`,
		...Object.entries(fields).map(([key, value]) => `${key}=${value}`),
	].join(" ");

/** The only writer of logs. The Backend runs as a systemd service, so stdout lands in the journal. */
export function log<K extends LogKind>(kind: K, fields: Fields[K]) {
	process.stdout.write(`${line(kind, fields)}\n`);
}
