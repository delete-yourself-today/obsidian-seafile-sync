export type SyncReason = "manual" | "startup" | "interval" | "change" | "resume" | "notification" | "pending" | "retry";

interface Schedule {
	pollSeconds: number;
	intervalMinutes: number;
	syncOnChangeSeconds: number;
}

type Timer = SyncReason | "poll";
interface Clock {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	now(): number;
}

// One owner for automatic sync timers. The socket manages its own transport retries.
export class SyncScheduler {
	private timers = new Map<Timer, number>();
	private active = false;
	private attempts = 0;
	private lastCheck = 0;
	private queued = false;
	private settings: Schedule = { pollSeconds: 0, intervalMinutes: 0, syncOnChangeSeconds: 0 };

	constructor(
		private run: (reason: SyncReason) => void,
		private poll: () => void,
		private connected: () => boolean,
		private clock: Clock = {
			setTimeout: (fn, ms) => window.setTimeout(fn, ms),
			clearTimeout: id => window.clearTimeout(id),
			now: Date.now,
		},
	) {}

	private cancel(key: Timer) {
		const id = this.timers.get(key);
		if (id !== undefined) this.clock.clearTimeout(id);
		this.timers.delete(key);
	}

	private after(key: Timer, ms: number, fire: () => void) {
		this.cancel(key);
		if (!this.active || ms <= 0) return;
		this.timers.set(key, this.clock.setTimeout(() => {
			this.timers.delete(key);
			fire();
		}, ms));
	}

	private repeat(key: "poll" | "interval", ms: number, fire: () => void) {
		const tick = () => {
			this.after(key, ms, tick);
			fire();
		};
		this.after(key, ms, tick);
	}

	configure(s: Schedule, active: boolean) {
		if (!active) return this.stop();
		const { pollSeconds, intervalMinutes, syncOnChangeSeconds } = s;
		if (!this.active || pollSeconds !== this.settings.pollSeconds) {
			this.active = true;
			this.repeat("poll", pollSeconds > 0 ? Math.max(10, pollSeconds) * 1000 : 0, () => {
				if (this.connected() && this.clock.now() - this.lastCheck < 300000) return;
				this.lastCheck = this.clock.now();
				this.poll();
			});
		}
		if (intervalMinutes !== this.settings.intervalMinutes) {
			this.repeat("interval", intervalMinutes * 60000, () => this.run("interval"));
		}
		const reschedule = this.timers.has("change") && syncOnChangeSeconds !== this.settings.syncOnChangeSeconds;
		this.settings = { pollSeconds, intervalMinutes, syncOnChangeSeconds };
		if (reschedule) this.edit();
	}

	startup() { this.after("startup", 3000, () => this.run("startup")); }
	edit() { this.after("change", this.settings.syncOnChangeSeconds * 1000, () => this.run("change")); }

	// A new full scan already covers events queued before it began.
	startingFullSync() { this.cancel("pending"); }
	queue() { this.queued = this.active; }
	finished() {
		if (!this.queued) return;
		this.queued = false;
		this.after("pending", 2000, () => this.run("pending"));
	}

	// Retry a fresh reconciliation, never replay a failed write directly.
	retry() {
		if (!this.active || this.timers.has("retry") || this.attempts >= 4) return;
		this.after("retry", 10000 * 2 ** this.attempts++, () => this.run("retry"));
	}

	recovered() {
		this.cancel("retry");
		this.attempts = 0;
	}

	stop() {
		this.active = this.queued = false;
		this.recovered();
		for (const key of this.timers.keys()) this.cancel(key);
		this.lastCheck = 0;
		this.settings = { pollSeconds: 0, intervalMinutes: 0, syncOnChangeSeconds: 0 };
	}
}
