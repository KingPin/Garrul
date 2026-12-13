/**
 * Regression tests for Opbot button generation (`buttonsFor` in cards.ts).
 */
import { describe, expect, it } from "vitest";
import { buttonsFor, type OpButton } from "../src/lib/opbot/cards";

const flatActions = (rows: OpButton[][]): string[] =>
	rows.flatMap((row) => row.map((b) => b.action));

describe("buttonsFor deleted comments", () => {
	it("hides Approve, Spam, Delete, Reply, and Restore for deleted comments", () => {
		const rows = buttonsFor("deleted", { reported: false });
		const actions = flatActions(rows);
		expect(actions).toEqual(["ban"]);
		for (const forbidden of ["approve", "spam", "delete", "reply", "restore"]) {
			expect(actions).not.toContain(forbidden);
		}
		for (const row of rows) {
			expect(row.length).toBeGreaterThan(0);
		}
	});

	it("preserves resolve on reported deleted comments and nx in queue mode, including redacted rows", () => {
		const discordReportedQueue = buttonsFor("deleted", {
			reported: true,
			queue: true,
			banLabel: "banr",
		});
		expect(discordReportedQueue.map((row) => row.map((b) => b.action))).toEqual([
			["banr", "resolve"],
			["nx"],
		]);

		// Redacted deletion still presents as status === "deleted" in the card model.
		const redactedNoReports = buttonsFor("deleted", {
			reported: false,
			queue: true,
		});
		expect(redactedNoReports.map((row) => row.map((b) => b.action))).toEqual([
			["ban"],
			["nx"],
		]);
	});
});
