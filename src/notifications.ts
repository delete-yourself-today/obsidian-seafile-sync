import type { SeafileApi } from "./seafile";

// Notifications are hints. Only the normal sync engine fetches or changes files.
export class LibraryNotifications {
	private socket?: WebSocket;
	private retry?: ReturnType<typeof setTimeout>;
	private deadline?: ReturnType<typeof setTimeout>;
	private burst?: ReturnType<typeof setTimeout>;
	private attempts = 0;
	private stopped = false;
	private readyAt = 0;

	constructor(
		private api: Pick<SeafileApi, "server" | "notificationToken">,
		private repos: string[],
		private changed: () => void,
		private log: (message: string) => void,
		private open = (url: string) => new WebSocket(url),
	) {}

	get connected() {
		return this.readyAt > 0;
	}

	start() {
		if (this.stopped || this.socket || this.retry || !this.repos.length) return;
		try {
			const url = new URL(this.api.server + "/notification");
			if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return;
			url.protocol = "wss:";
			const ws = this.socket = this.open(url.href);
			this.deadline = setTimeout(() => this.failed(ws), 20000);
			ws.onclose = ws.onerror = () => this.failed(ws);
			ws.onopen = () => void this.subscribe(ws);
			ws.onmessage = ({ data }) => {
				if (ws !== this.socket || typeof data !== "string") return;
				try {
					const msg = JSON.parse(data);
					if (msg.type === "jwt-expired") return this.failed(ws);
					if (msg.type !== "repo-update" || !this.repos.includes(msg.content?.repo_id)) return;
					// Collapse bursts without starving the callback during long uploads.
					if (!this.burst) this.burst = setTimeout(() => {
						this.burst = undefined;
						if (!this.stopped) this.changed();
					}, 500);
				} catch { /* Ignore unrelated or malformed events. */ }
			};
		} catch {
			this.failed(this.socket);
		}
	}

	private async subscribe(ws: WebSocket) {
		try {
			const repos = await Promise.all(this.repos.map(async id => ({
				id, jwt_token: await this.api.notificationToken(id),
			})));
			if (this.socket !== ws) return;
			ws.send(JSON.stringify({ type: "subscribe", content: { repos } }));
			clearTimeout(this.deadline);
			this.readyAt = Date.now();
			this.log("WebSocket: subscribed to library updates");
			if (this.attempts) this.changed(); // catch changes missed during a disconnect
		} catch {
			this.failed(ws);
		}
	}

	private failed(ws?: WebSocket) {
		if (this.stopped || this.socket !== ws || this.retry) return;
		if (this.readyAt && Date.now() - this.readyAt > 60000) this.attempts = 0;
		this.disconnect();
		const delay = Math.min(300, 10 * 2 ** this.attempts++);
		this.log(`WebSocket: using polling, retry in ${delay}s`);
		this.retry = setTimeout(() => {
			this.retry = undefined;
			this.start();
		}, delay * 1000);
	}

	private disconnect() {
		clearTimeout(this.deadline);
		const ws = this.socket;
		this.socket = undefined;
		this.readyAt = 0;
		if (ws) {
			ws.onclose = ws.onerror = ws.onopen = ws.onmessage = null;
			ws.close();
		}
	}

	stop() {
		this.stopped = true;
		clearTimeout(this.retry);
		clearTimeout(this.burst);
		this.disconnect();
	}
}
