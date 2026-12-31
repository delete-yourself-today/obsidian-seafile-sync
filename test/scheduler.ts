import { SyncScheduler } from "../src/scheduler";

export function checkScheduler(check: (message: string, ok: boolean) => void) {
	let now = 0;
	let id = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const clock = {
		now: () => now,
		setTimeout(fn: () => void, ms: number) {
			timers.set(++id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(key: number) { timers.delete(key); },
	};
	function advance(ms: number) {
		const until = now + ms;
		while (timers.size) {
			const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
			if (timer.at > until) break;
			now = timer.at;
			timers.delete(key);
			timer.fn();
		}
		now = until;
	}

	const calls: string[] = [];
	let connected = false;
	const scheduler = new SyncScheduler(reason => calls.push(reason), () => calls.push("poll"), () => connected, clock);
	const settings = { pollSeconds: 30, intervalMinutes: 0, syncOnChangeSeconds: 3 };
	scheduler.configure(settings, true);
	scheduler.edit();
	advance(2000);
	scheduler.edit();
	advance(2999);
	check("typing resets debounce", calls.length === 0);
	advance(1);
	check("one local check after typing", calls.join() === "change");
	scheduler.queue();
	scheduler.finished();
	scheduler.startingFullSync();
	check("new scan supersedes pending check", timers.size === 1);
	scheduler.queue();
	scheduler.queue();
	scheduler.finished();
	advance(2000);
	check("concurrent events queue one full check", calls.join() === "change,pending");
	scheduler.retry();
	scheduler.retry();
	advance(10000);
	check("retries coalesce", calls.join() === "change,pending,retry");
	scheduler.retry();
	advance(13000);
	check("polling survives failure with full interval disabled", calls.at(-1) === "poll");
	advance(7000);
	check("retry backs off", calls.at(-1) === "retry");
	connected = true;
	scheduler.retry();
	advance(40000);
	scheduler.retry();
	advance(80000);
	scheduler.retry();
	advance(160000);
	check("retry burst bounded to four", calls.filter(x => x === "retry").length === 4);
	check("socket skips ordinary polls", calls.filter(x => x === "poll").length === 1);
	advance(13000);
	check("socket retains fallback check", calls.at(-1) === "poll");
	scheduler.recovered();
	scheduler.retry();
	scheduler.recovered();
	check("success cancels retry", timers.size === 1);
	scheduler.configure({ ...settings, intervalMinutes: 5 }, true);
	scheduler.retry();
	scheduler.edit();
	scheduler.startup();
	scheduler.stop();
	check("stop clears all timers", timers.size === 0);
	scheduler.configure({ ...settings, intervalMinutes: 5 }, true);
	advance(300000);
	check("resume restores periodic checks", calls.includes("interval"));
	scheduler.stop();
}
