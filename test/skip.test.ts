import { describe, expect, it } from "vitest";

import { Accel } from "../src/accel";
import type { Track } from "../src/spotify/api";
import { predictSkip } from "../src/spotify/store";

const track = (id: string): Track => ({ id, uri: `spotify:track:${id}`, name: id, duration_ms: 200000 });

describe("predictSkip", () => {
	it("shows the queued track for next", () => {
		expect(predictSkip(1000, 1, track("b"), track("a"))).toMatchObject({ id: "b" });
		expect(predictSkip(1000, 1, undefined, track("a"))).toBeUndefined();
	});
	it("goes back early in a track and restarts later in it", () => {
		expect(predictSkip(1000, -1, track("b"), track("a"))).toMatchObject({ id: "a" });
		expect(predictSkip(30000, -1, track("b"), track("a"))).toBe("restart");
	});
});

describe("Accel", () => {
	it("keeps single steps for slow turns and short lists", () => {
		const a = new Accel();
		expect([0, 200, 400].map((t) => a.ticks(1, 100, t))).toEqual([1, 1, 1]);
		const b = new Accel();
		expect([0, 10, 20, 30, 40].map((t) => b.ticks(1, 10, t))).toEqual([1, 1, 1, 1, 1]);
	});
	it("speeds up during a sustained fast spin", () => {
		const a = new Accel();
		const steps = Array.from({ length: 10 }, (_, i) => a.ticks(1, 500, 1000 + i * 30));
		expect(steps[4]).toBe(2);
		expect(steps[9]).toBe(5);
	});
});
