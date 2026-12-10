import { expect, test } from "bun:test";
import { errorKind, line, log } from "./log";

test("an entry is its priority, kind and fields on one line", () => {
	expect(
		line("job_attempt_failed", {
			job: "42",
			attempt: 2,
			reason: "threw",
			error: errorKind(new TypeError("Subject: invoice")),
		}),
	).toBe("<3>job_attempt_failed job=42 attempt=2 reason=threw error=TypeError");
});

test("an error's kind is its class, never its message or a thrown value", () => {
	expect(errorKind(new RangeError("to: a@b.c"))).toBe(
		errorKind(new RangeError("")),
	);
	expect(errorKind("to: a@b.c")).toBe(errorKind(undefined));
});

// Never called: `tsc` fails if any line below stops being a type error
export function freeTextDoesNotCompile(text: string) {
	const error = errorKind(undefined);
	// @ts-expect-error an id is digits only
	log("job_not_recorded", { job: "subject: invoice", error });
	// @ts-expect-error a plain string is not an id
	log("job_not_recorded", { job: text, error });
	// @ts-expect-error no entry has a message field
	log("job_not_recorded", { job: "42", error, message: text });
	// @ts-expect-error a reason is a closed enum
	log("job_attempt_failed", { job: "42", attempt: 1, reason: text, error });
	// @ts-expect-error an error's kind comes only from errorKind
	log("page_failed", { error: text });
	// @ts-expect-error an entry takes only its declared fields
	log("listening", { port: 1, text });
	// @ts-expect-error only declared kinds exist
	log("debug", { text });
}
