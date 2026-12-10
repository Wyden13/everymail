import type { Provider } from "./oidc";

/** An id as Bun returns a BIGINT column: digits only, so free text does not type-check. */
export type Id = `${bigint}`;

/** Every entry the Backend logs, with its fields. A field is an id, a number (a duration in ms, a count) or a
 * closed enum, never a string: mail content, prompts and tokens cannot reach the journal. */
type Fields = {
	listening: { port: number };
	job_attempt_failed: {
		job: Id;
		attempt: number;
		reason: "timed_out" | "threw";
	};
	job_not_recorded: { job: Id };
	executor_pass_failed: Record<string, never>;
	page_failed: Record<string, never>;
	rpc_failed: { stage: "authorize" | "call" };
	sign_in_rejected: { provider: Provider };
	sign_in_failed: { provider: Provider };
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
