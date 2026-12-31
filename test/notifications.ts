import { LibraryNotifications } from "../src/notifications";
import { SeafileApi } from "../src/seafile";

export async function checkNotifications(check: (name: string, ok: boolean) => void) {
	const requests: string[] = [];
	const logs: string[] = [];
	const api = new SeafileApi(async req => {
		requests.push(req.url);
		return { text: '{"token":"temporary"}', status: 200, arrayBuffer: new ArrayBuffer(0), headers: {} };
	}, "https://example.test/seafile/", "account-token", false, true);
	const sockets: WebSocket[] = [];
	const urls: string[] = [];
	const sent: string[] = [];
	let changes = 0, closed = 0;
	const open = (url: string) => {
		urls.push(url);
		const socket = { send: (s: string) => sent.push(s), close: () => closed++ } as WebSocket;
		sockets.push(socket);
		return socket;
	};
	const client = new LibraryNotifications(api, ["one", "two"], () => changes++, s => logs.push(s), open);
	const tick = () => new Promise<void>(r => setImmediate(r));
	const emit = (ws: WebSocket, data: string) => ws.onmessage?.call(ws, { data } as MessageEvent);
	const event = '{"type":"repo-update","content":{"repo_id":"one"}}';
	client.start();
	const first = sockets[0];
	first.onopen?.call(first, {} as Event);
	await tick();
	check("same-origin socket including server prefix", urls[0] === "wss://example.test/seafile/notification");
	check("one web token per library", requests.length === 2 && requests[0].endsWith("/api/v2.1/repos/one/repo-notification-jwt-token/"));
	check("subscribe with scoped tokens only", client.connected && sent[0] === JSON.stringify({
		type: "subscribe", content: { repos: [{ id: "one", jwt_token: "temporary" }, { id: "two", jwt_token: "temporary" }] },
	}));
	emit(first, "invalid");
	emit(first, '{"type":"repo-update","content":{"repo_id":"other"}}');
	emit(first, '{"type":"file-lock-changed","content":{"repo_id":"one"}}');
	await new Promise(r => setTimeout(r, 550));
	check("ignore unrelated events", changes === 0);
	emit(first, event);
	emit(first, event);
	await new Promise(r => setTimeout(r, 550));
	check("coalesce updates", changes === 1);
	emit(first, '{"type":"jwt-expired","content":{"repo_id":"one"}}');
	check("expiry restores polling immediately", !client.connected && closed === 1);
	await new Promise(r => setTimeout(r, 10100));
	check("reconnect after expiry", sockets.length === 2);
	sockets[1].onopen?.call(sockets[1], {} as Event);
	await tick();
	check("refresh tokens and catch up after reconnect", requests.length === 4 && changes === 2 && client.connected);
	emit(sockets[1], event);
	client.stop();
	await new Promise(r => setTimeout(r, 550));
	check("closing cancels queued updates", changes === 2 && !client.connected);
	const invalid = new LibraryNotifications({server:"http://example.test", notificationToken: async () => ""}, ["one"], () => {}, () => {}, open);
	invalid.start();
	check("no plaintext WebSocket", sockets.length === 2);
	const stopped = new LibraryNotifications(api, ["one"], () => changes++, () => {}, open);
	stopped.start();
	sockets[2].onopen?.call(sockets[2], {} as Event);
	stopped.stop();
	await tick();
	check("no subscription after shutdown during authentication", sent.length === 2 && closed === 3);
	check("credentials absent from logs", !logs.join("").includes("temporary") && !logs.join("").includes("account-token"));
}
