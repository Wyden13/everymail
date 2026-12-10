import { expect, test } from "bun:test";
import { line, log } from "./log";

test("an entry is its priority, kind and fields on one line", () => {
	expect(
		line("job_attempt_failed", { job: "42", attempt: 2, reason: "threw" }),
	).toBe("<3>job_attempt_failed job=42 attempt=2 reason=threw");
});

// Never called: `tsc` fails if any line below stops being a type error
export function freeTextDoesNotCompile(text: string) {
	// @ts-expect-error an id is digits only
	log("job_not_recorded", { job: "subject: invoice" });
	// @ts-expect-error a plain string is not an id
	log("job_not_recorded", { job: text });
	// @ts-expect-error no entry has a message field
	log("job_not_recorded", { job: "42", message: text });
	// @ts-expect-error a reason is a closed enum
	log("job_attempt_failed", { job: "42", attempt: 1, reason: text });
	// @ts-expect-error an entry with no fields takes none
	log("page_failed", { error: text });
	// @ts-expect-error only declared kinds exist
	log("debug", { text });
}
