import type { DataAdapter } from "obsidian";
import type { SyncState } from "./types";

type Storage = Pick<DataAdapter, "read" | "write" | "exists" | "remove" | "rename">;

export async function loadSnapshot(a: Storage, path: string): Promise<SyncState | null> {
	// An interrupted replacement may leave only the completed temporary file.
	const pending = !(await a.exists(path));
	const source = pending ? path + ".tmp" : path;
	if (pending && !(await a.exists(source))) return null;
	const state = JSON.parse(await a.read(source)) as SyncState;
	if (state?.version !== 1 || !state.files || !Array.isArray(state.dirs)) throw new Error("Invalid sync state");
	if (pending) await a.rename(source, path);
	return state;
}

export async function saveSnapshot(a: Storage, path: string, state: SyncState) {
	const tmp = path + ".tmp";
	await a.write(tmp, JSON.stringify(state));
	if (await a.exists(path)) await a.remove(path);
	await a.rename(tmp, path);
}
