import { SyncScheduler, type SyncReason } from "./scheduler";
import { LibraryNotifications } from "./notifications";
import { loadSnapshot, saveSnapshot } from "./state";
import { App, debounce, Menu, Modal, Notice, Platform, Plugin, requestUrl, setIcon, TAbstractFile, TFile, TFolder } from "obsidian";
import { fmt } from "./time";
import { AdapterBaseStore, ObsidianLocal } from "./local";
import { t } from "./i18n";
import { Http, SeafileApi, SeafileError, SeafileRemote } from "./seafile";
import { DEFAULT_SETTINGS, SeafileSettingTab, Settings } from "./settings";
import { ConflictCopy, ConflictModal, ConflictsModal, findConflict, HistoryModal, PullModal, TrashModal } from "./ui";
import { emptyState, SyncEngine } from "./sync";
import { SyncState } from "./types";
import { extOf, globToRegExp, normalizeRel, parseConflictName } from "./util";

const NOTE_EXT = new Set(["md", "canvas", "base"]);
const TEXT_EXT = new Set(["md", "txt", "canvas", "base", "json", "css", "js", "csv", "html", "xml", "yml", "yaml", "svg"]);
/** Keep old server profiles excluded after removing the profile feature. */
const PROFILE_DIR = ".seafile-vault-sync";

function absIn(remoteFolder: string, rel: string): string {
	const b = normalizeRel(remoteFolder);
	return "/" + [b, rel].filter(Boolean).join("/");
}
const TYPE_EXT: Record<"images" | "audio" | "video" | "pdf", Set<string>> = {
	images: new Set(["png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif", "heic", "heif", "tif", "tiff", "ico"]),
	audio: new Set(["mp3", "wav", "m4a", "ogg", "oga", "flac", "aac", "opus", "3gp", "wma"]),
	video: new Set(["mp4", "mov", "mkv", "avi", "webm", "ogv", "m4v", "wmv"]),
	pdf: new Set(["pdf"]),
};

const obsidianHttp: Http = async (req) => {
	const r = await requestUrl({
		url: req.url,
		method: req.method || "GET",
		headers: req.headers,
		body: req.body,
		contentType: req.contentType,
		throw: false,
	});
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(r.headers || {})) headers[k.toLowerCase()] = String(v);
	return {
		status: r.status,
		headers,
		get text() {
			return r.text;
		},
		get arrayBuffer() {
			return r.arrayBuffer;
		},
	};
};

export default class SeafileSyncPlugin extends Plugin {
	settings!: Settings;
	http: Http = obsidianHttp;
	private syncing = false;
	private scheduler = new SyncScheduler(
		reason => void this.sync(reason),
		() => void this.poll(),
		() => !!this.updates?.connected,
	);
	private statusEl: HTMLElement | null = null;
	private ribbonEl: HTMLElement | null = null;
	private logLines: string[] = [];
	// Only clear events observed before a successful scan. Edits can arrive mid-transfer.
	private touched = new Map<string, number>();
	private revision = 0;
	private lastSyncAt = 0;
	/** Last synced size/mtime of every vault file (for the explorer badges). */
	private synced = new Map<string, { m: number; s: number }>();
	/** Library root at the last completed sync. */
	private lastRoot: string | null = null;
	private progressNotice: Notice | null = null;

	private get pluginDir() {
		return this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
	}
	private get statePath() { return `${this.pluginDir}/sync-state.json`; }

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new SeafileSettingTab(this.app, this));

		this.ribbonEl = this.addRibbonIcon("refresh-cw", "Sync with Seafile", () => void this.sync("manual"));
		if (!Platform.isMobile) {
			this.statusEl = this.addStatusBarItem();
			this.statusEl.addClass("mod-clickable");
			this.statusEl.onClickEvent(() => void this.sync("manual"));
			this.setStatus(this.settings.paused ? "paused" : "idle");
		}

		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync("manual") });
		this.addCommand({
			id: "toggle-pause",
			name: "Pause / resume automatic sync",
			callback: async () => {
				this.settings.paused = !this.settings.paused;
				await this.saveSettings();
				this.setStatus(this.settings.paused ? "paused" : "idle");
				new Notice(t(this.settings.paused ? "paused" : "resumed"));
			},
		});
		this.addCommand({ id: "show-log", name: "Show sync log", callback: () => this.showLog() });
		this.addCommand({
			id: "version-history",
			name: "Show version history of this file",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.isConfigured()) return false;
				if (!checking) new HistoryModal(this.app, this, f).open();
				return true;
			},
		});
		this.addCommand({
			id: "restore-deleted",
			name: "Restore deleted files from the server trash",
			checkCallback: (checking) => {
				if (!this.isConfigured()) return false;
				if (!checking) new TrashModal(this.app, this).open();
				return true;
			},
		});
		this.addCommand({
			id: "resolve-conflict",
			name: "Resolve conflict in this file",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				const c = f && this.isTextPath(f.path) ? findConflict(this.app, f) : null;
				if (!c) return false;
				if (!checking) new ConflictModal(this.app, this, c.main, c.copy, c.device).open();
				return true;
			},
		});
		this.addCommand({
			id: "pull-from-server",
			name: "Replace this file with the server version",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.isConfigured() || !this.resolveRemote(f.path)) return false;
				if (!checking) new PullModal(this.app, this, f).open();
				return true;
			},
		});
		this.addCommand({ id: "show-conflicts", name: "Show all sync conflicts", callback: () => new ConflictsModal(this.app, this).open() });
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu: Menu, f: TAbstractFile) => {
				if (!(f instanceof TFile) || !this.isConfigured() || !this.resolveRemote(f.path)) return;
				menu.addItem((i) => i.setTitle(t("menuHistory")).setIcon("history").setSection("action").onClick(() => new HistoryModal(this.app, this, f).open()));
				menu.addItem((i) => i.setTitle(t("menuPull")).setIcon("cloud-download").setSection("action").onClick(() => new PullModal(this.app, this, f).open()));
				const c = this.isTextPath(f.path) ? findConflict(this.app, f) : null;
				if (c) menu.addItem((i) => i.setTitle(t("menuConflict")).setIcon("git-merge").setSection("action").onClick(() => new ConflictModal(this.app, this, c.main, c.copy, c.device).open()));
			})
		);

		const onChange = (f: TAbstractFile) => this.onVaultChange(f.path, f instanceof TFolder);
		this.registerEvent(this.app.vault.on("modify", onChange));
		this.registerEvent(this.app.vault.on("create", onChange));
		this.registerEvent(this.app.vault.on("delete", onChange));
		this.registerEvent(this.app.vault.on("rename", (f, old) => {
			this.onVaultChange(f.path, f instanceof TFolder);
			this.onVaultChange(old, f instanceof TFolder);
		}));

		this.registerDomEvent(window, "online", () => {
			this.refreshNotifications();
			if (this.updates) void this.poll();
		});
		this.registerDomEvent(window, "offline", () => this.stopNotifications());
		this.registerDomEvent(document, "visibilitychange", () => {
			this.refreshNotifications();
			if (document.visibilityState === "visible" && this.settings.syncOnResume && this.isConfigured()) {
				if (this.updates || !this.lastSyncAt || Date.now() - this.lastSyncAt > 30_000) void this.sync("resume");
			}
		});

		this.app.workspace.onLayoutReady(() => {
			// layout ready → vault index is loaded; give other plugins a moment.
			this.notificationsReady = true;
			this.refreshNotifications();
			if (this.settings.syncOnStartup) this.scheduler.startup();
			void this.loadSyncedIndex().catch((e) => this.log("Cannot load sync index: " + e.message));
			this.watchExplorer();
		});
		this.registerEvent(this.app.workspace.on("layout-change", () => this.watchExplorer()));
	}

	showLog() {
		new LogModal(this.app, this.logLines).open();
	}

	onunload() {
		this.notificationsReady = false;
		this.scheduler.stop();
		this.stopNotifications();
		for (const o of this.observers) o.disconnect();
		document.body.removeClass("seafile-sync-badges");
		this.progressNotice?.hide();
	}

	// ---------- secrets (OS keychain via Obsidian SecretStorage, never in data.json)

	private secretKey(kind: "token" | "repo-password"): string {
		return `seafile-vault-sync-${this.settings.secretId}-${kind}`;
	}
	getToken(): string {
		return this.app.secretStorage.getSecret(this.secretKey("token")) ?? "";
	}
	setToken(v: string) {
		this.stopNotifications();
		this.app.secretStorage.setSecret(this.secretKey("token"), v);
		this.refreshNotifications();
	}
	getRepoPassword(): string {
		return this.app.secretStorage.getSecret(this.secretKey("repo-password")) ?? "";
	}
	setRepoPassword(v: string) {
		this.app.secretStorage.setSecret(this.secretKey("repo-password"), v);
	}

	async loadSettings() {
		const saved = (await this.loadData()) as (Partial<Settings> & { extraLibraries?: unknown[] }) | null;
		if (saved?.extraLibraries?.length) {
			const message = "Seafile sync stopped. This vault has legacy library mappings. Use 1.5.1 to separate those folders before upgrading.";
			new Notice(message, 0);
			throw new Error(message);
		}
		if (saved) delete saved.extraLibraries;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? {});
		let dirty = false;
		if (!this.settings.secretId) {
			this.settings.secretId = Math.random().toString(36).slice(2, 10);
			dirty = true;
		}
		// Move secrets saved by 1.0-1.1 out of data.json into the keychain.
		const legacy = this.settings as unknown as { token?: string; repoPassword?: string };
		if (legacy.token) {
			this.setToken(legacy.token);
			dirty = true;
		}
		if (legacy.repoPassword) {
			this.setRepoPassword(legacy.repoPassword);
			dirty = true;
		}
		delete legacy.token;
		delete legacy.repoPassword;
		if (dirty) await this.saveData(this.settings);
		if (!this.settings.deviceName) {
			this.settings.deviceName = Platform.isAndroidApp ? "Android" : Platform.isIosApp ? "iOS" : Platform.isMacOS ? "Mac" : Platform.isWin ? "Windows" : "Desktop";
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.refreshNotifications();
	}

	private notificationsReady = false;
	private updates?: LibraryNotifications;
	private subscription = "";

	private stopNotifications() {
		this.updates?.stop();
		this.updates = undefined;
		this.subscription = "";
	}

	private refreshNotifications() {
		const s = this.settings;
		const active = this.notificationsReady && !s.paused && this.isConfigured();
		this.scheduler.configure(s, active);
		if (!active || !s.notifications || s.pollSeconds <= 0 || !/^https:\/\//i.test(s.server) ||
			document.visibilityState !== "visible" || navigator.onLine === false || (s.wifiOnly && this.onCellular())) {
			this.stopNotifications();
			return;
		}
		const subscription = JSON.stringify([s.server, s.repoId]);
		if (this.subscription === subscription) return;
		this.stopNotifications();
		this.subscription = subscription;
		this.updates = new LibraryNotifications(this.api(), [s.repoId], () => {
			if (document.visibilityState === "visible") void this.sync("notification");
		}, message => this.log(message));
		this.updates.start();
	}

	/** One small request per library: has anything changed since our last sync? */
	private polling = false;
	private async poll() {
		if (this.polling || this.syncing || !this.isConfigured() || this.settings.paused) return;
		if (Platform.isMobile && document.visibilityState !== "visible") return; // save phone battery
		if (this.settings.wifiOnly && this.onCellular()) return;
		this.polling = true;
		try {
			const api = this.api();
			const repo = this.settings.repoId;
			const info = await api.repoInfo(repo);
			if (this.notificationsReady && repo === this.settings.repoId && (info.root === null || info.root !== this.lastRoot)) void this.sync("interval");
		} catch {
			this.scheduler.retry();
		} finally {
			this.polling = false;
		}
	}

	isConfigured(): boolean {
		const s = this.settings;
		return !!(s.server && s.repoId && this.getToken());
	}

	api(): SeafileApi {
		const token = this.getToken();
		if (!this.settings.server || !token) throw new Error("Not signed in");
		return new SeafileApi(this.http, this.settings.server, token, this.settings.rewriteFileServer, this.settings.readOnly);
	}

	// ---------- triggers

	private onVaultChange(path: string, isDir: boolean) {
		this.badgesSoon();
		if (!this.isConfigured() || this.isIgnored(path, isDir)) return;
		if (!isDir) this.touched.set(path, ++this.revision);
		this.scheduler.edit();
	}

	// ---------- ignore rules

	private ignoreCache: { src: string; res: RegExp[] } | null = null;

	/** Settings-folder rules: which parts of .obsidian the user chose to sync. */
	private configAllowed(rel: string, isDir: boolean): boolean {
		const s = this.settings;
		if (!s.syncConfigDir) return false;
		if (rel === "") return true;
		const parts = rel.split("/");
		if (parts[0] === "plugins") {
			if (parts.length === 1 || (isDir && parts.length === 2)) return s.cfgPlugins || s.cfgPluginSettings;
			const isCode = parts.length === 3 && ["main.js", "manifest.json", "styles.css"].includes(parts[2]);
			return isCode ? s.cfgPlugins : s.cfgPluginSettings;
		}
		if (parts[0] === "themes" || parts[0] === "snippets" || rel === "appearance.json") return s.cfgAppearance;
		if (rel === "hotkeys.json") return s.cfgHotkeys;
		if (rel === "community-plugins.json") return s.cfgPlugins;
		return s.cfgCore; // app.json, core-plugins.json, graph.json, bookmarks.json, …
	}

	/** Attachment-type switches (notes themselves are always synced). */
	private typeAllowed(path: string): boolean {
		const s = this.settings;
		const ext = extOf(path);
		if (NOTE_EXT.has(ext)) return true;
		if (TYPE_EXT.images.has(ext)) return s.syncImages;
		if (TYPE_EXT.audio.has(ext)) return s.syncAudio;
		if (TYPE_EXT.video.has(ext)) return s.syncVideo;
		if (TYPE_EXT.pdf.has(ext)) return s.syncPdf;
		return s.syncOther;
	}

	/** Exclude plugin's own files, settings folder, file types, patterns. */
	private ignoredCommon(path: string, isDir: boolean): boolean {
		const cfg = this.app.vault.configDir;
		const own = this.pluginDir;
		if (this.under(path, own)) return true;
		if (path === `${cfg}/workspace.json` || path === `${cfg}/workspace-mobile.json`) return true;
		if (path === PROFILE_DIR || path.startsWith(PROFILE_DIR + "/")) return true;
		if (path === cfg || path.startsWith(cfg + "/")) {
			if (!this.configAllowed(path === cfg ? "" : path.slice(cfg.length + 1), isDir)) return true;
		} else if (!isDir && !this.typeAllowed(path)) return true;
		const src = this.settings.ignore;
		if (!this.ignoreCache || this.ignoreCache.src !== src) {
			const res: RegExp[] = [];
			for (const line of src.split("\n")) {
				const l = line.trim();
				if (!l || l.startsWith("#")) continue;
				try {
					res.push(globToRegExp(l));
				} catch {
					/* bad pattern */
				}
			}
			this.ignoreCache = { src, res };
		}
		return this.ignoreCache.res.some((r) => r.test(path));
	}

	private under(path: string, folder: string): boolean {
		return path === folder || path.startsWith(folder + "/");
	}

	private onlyFolders(): string[] {
		return this.settings.onlyFolders.split("\n").map(normalizeRel).filter(Boolean);
	}

	/** Is `path` excluded from the main vault ↔ library sync? */
	isIgnored(path: string, isDir = false): boolean {
		if (this.ignoredCommon(path, isDir)) return true;
		const cfg = this.app.vault.configDir;
		const only = this.onlyFolders();
		if (only.length && path.includes("/") && !this.under(path, cfg)) {
			const inside = only.some((f) => this.under(path, f));
			const ancestor = isDir && only.some((f) => f.startsWith(path + "/"));
			if (!inside && !ancestor) return true;
		}
		return false;
	}

	isTextPath(path: string): boolean {
		const ext = extOf(path);
		return TEXT_EXT.has(ext) || this.settings.mergeExtensions.split(",").some((e) => e.trim().replace(/^\./, "").toLowerCase() === ext);
	}

	resolveRemote(path: string): { repo: string; abs: string } | null {
		const { repoId, remoteFolder } = this.settings;
		if (!repoId || this.isIgnored(path)) return null;
		return { repo: repoId, abs: absIn(remoteFolder, path) };
	}

	/** Is a trash entry (absolute path in the main library) inside the synced folder? */
	trashRelevant(repo: string, abs: string): boolean {
		const base = absIn(this.settings.remoteFolder, "");
		const pre = base === "/" ? "/" : base + "/";
		if (repo !== this.settings.repoId || !abs.startsWith(pre)) return false;
		const rel = abs.slice(pre.length);
		return !!rel && !(rel === PROFILE_DIR || rel.startsWith(PROFILE_DIR + "/"));
	}

	displayPath(abs: string): string {
		const base = absIn(this.settings.remoteFolder, "");
		return base === "/" ? abs.slice(1) : abs.startsWith(base + "/") ? abs.slice(base.length + 1) : abs;
	}

	// ---------- state

	private async loadState(): Promise<SyncState> {
		const s = this.settings;
		const target = [s.server.replace(/\/+$/, ""), s.repoId, normalizeRel(s.remoteFolder)].join("|");
		const st = await loadSnapshot(this.app.vault.adapter, this.statePath);
		if (st?.target === target) return st;
		if (st) this.log("Sync target changed — starting with a fresh state");
		return emptyState(target);
	}

	async resetState() {
		const a = this.app.vault.adapter;
		for (const path of [this.statePath + ".tmp", this.statePath]) {
			if (await a.exists(path)) await a.remove(path);
		}
		this.synced.clear();
		this.lastRoot = null;
		this.refreshBadges();
	}

	private remember(st: SyncState) {
		this.synced.clear();
		for (const [p, f] of Object.entries(st.files)) this.synced.set(p, { m: f.lm, s: f.ls });
		this.lastRoot = st.changeToken;
	}

	private async loadSyncedIndex() {
		if (!this.isConfigured()) return;
		this.remember(await this.loadState());
		this.indexReady = true;
		this.refreshBadges();
	}

	// ---------- file explorer badges

	private indexReady = false;
	private observers: MutationObserver[] = [];
	private badgesSoon = debounce(() => this.refreshBadges(), 700, true);

	private watchExplorer() {
		for (const o of this.observers) o.disconnect();
		this.observers = [];
		for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
			const o = new MutationObserver(() => this.badgesSoon());
			o.observe(leaf.view.containerEl, { childList: true, subtree: true });
			this.observers.push(o);
		}
		this.badgesSoon();
	}

	/** Synced file that changed on this device since the last sync (orange badge). */
	isPending(path: string): boolean {
		const f = this.app.vault.getFileByPath(path);
		const st = this.synced.get(path);
		return !!f && !this.isIgnored(path) && (!st || st.m !== f.stat.mtime || st.s !== f.stat.size);
	}

	refreshBadges() {
		const on = this.settings.explorerBadges && this.isConfigured();
		document.body.toggleClass("seafile-sync-badges", on);
		for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
			leaf.view.containerEl.querySelectorAll<HTMLElement>(".nav-file-title[data-path]").forEach((el) => {
				const path = el.dataset.path ?? "";
				const pending = on && this.indexReady && this.isPending(path);
				if (el.hasClass("seafile-sync-pending") !== pending) {
					el.toggleClass("seafile-sync-pending", pending);
					if (pending) el.setAttr("data-seafile-tip", t("badgePending"));
				}
			});
		}
	}

	// ---------- UI helpers

	private log(msg: string) {
		const d = new Date();
		const line = `${d.toLocaleTimeString()} ${msg}`;
		this.logLines.push(line);
		if (this.logLines.length > 500) this.logLines.splice(0, this.logLines.length - 500);
		console.debug("[seafile-sync]", msg);
	}

	private lastSummary = "";

	setStatus(kind: "idle" | "sync" | "ok" | "error" | "offline" | "paused", text = "") {
		if (kind !== "sync" && kind !== "error" && kind !== "offline" && this.settings.paused) kind = "paused";
		if (this.ribbonEl) this.ribbonEl.toggleClass("seafile-sync-spinning", kind === "sync");
		if (!this.statusEl) return;
		this.statusEl.empty();
		for (const k of ["idle", "sync", "ok", "error", "offline", "paused"]) this.statusEl.removeClass(`seafile-sync-${k}`);
		this.statusEl.addClass(`seafile-sync-${kind}`);
		const icon = this.statusEl.createSpan({ cls: "seafile-sync-icon" });
		const icons = { idle: "cloud", ok: "cloud", sync: "refresh-cw", error: "alert-triangle", offline: "cloud-off", paused: "pause-circle" };
		setIcon(icon, icons[kind]);
		if (kind === "sync") icon.addClass("seafile-sync-spinning");
		const label =
			text ||
			(kind === "sync" ? t("statusSyncing") : kind === "paused" ? t("statusPaused") : kind === "error" || kind === "offline" ? t("statusError") : t("statusIdle"));
		this.statusEl.createSpan({ cls: "seafile-sync-label", text: label });
		const last = this.lastSyncAt
			? t("tooltipLast", { time: fmt("LT", this.lastSyncAt), summary: this.lastSummary }) + "\n"
			: "";
		this.statusEl.setAttr("aria-label", last + t("tooltip"));
		this.statusEl.setAttr("data-tooltip-position", "top");
	}

	/** Server version check, once per session (Seafile < 7 lacks replace-on-upload). */
	private versionChecked = false;
	private async checkServer(api: SeafileApi): Promise<void> {
		if (this.versionChecked) return;
		this.versionChecked = true;
		try {
			const v = await api.serverVersion();
			this.log(`server: Seafile ${v}`);
			if (parseInt(v, 10) < 7) new Notice(t("oldServer", { version: v }), 15000);
		} catch {
			/* not critical */
		}
	}

	// ---------- the sync

	private onCellular(): boolean {
		// Network Information API: available in Android WebView, absent elsewhere.
		const c = (navigator as unknown as { connection?: { type?: string } }).connection;
		return Platform.isMobile && c?.type === "cellular";
	}

	private async makeEngine(api: SeafileApi) {
		const s = this.settings;
		const remote = new SeafileRemote(api, s.repoId, s.remoteFolder, this.getRepoPassword() || undefined);
		const local = new ObsidianLocal(this.app, s.syncConfigDir);
		const bases = new AdapterBaseStore(this.app, `${this.pluginDir}/base`);
		const state = await this.loadState();
		const engine = new SyncEngine(local, remote, bases, state, {
			conflict: s.conflict,
			deviceName: s.deviceName || "device",
			mergeExtensions: s.mergeExtensions.split(",").map((x) => x.trim().toLowerCase().replace(/^\./, "")).filter(Boolean),
			maxFileSize: s.maxFileSizeMB * 1024 * 1024,
			concurrency: s.concurrency,
			readOnly: s.readOnly,
			syncEmptyDirs: s.syncEmptyDirs,
			deleteThreshold: s.deleteThreshold,
			wasTouched: (p) => this.touched.has(p),
			isIgnored: (p, d) => this.isIgnored(p, d),
			filterKey: JSON.stringify([
				s.readOnly, s.ignore, s.maxFileSizeMB, s.syncConfigDir, s.cfgCore, s.cfgAppearance, s.cfgHotkeys, s.cfgPlugins,
				s.cfgPluginSettings, s.syncImages, s.syncAudio, s.syncVideo, s.syncPdf, s.syncOther, s.syncEmptyDirs,
				s.onlyFolders,
			]),
			confirmDeletes: (l, r) => new ConfirmDeleteModal(this.app, l, r).ask(),
			onProgress: (d, total) => this.progress(d, total),
			log: (m) => this.log(m),
			saveState: (st) => saveSnapshot(this.app.vault.adapter, this.statePath, st),
		});
		return { engine, finish: () => this.remember(state) };
	}

	// ---------- manual actions on one file

	/** Overwrite a vault file with the server's current version and mark it synced. */
	async pullFromServer(path: string): Promise<"pulled" | "same" | "missing"> {
		if (!this.resolveRemote(path)) throw new Error(t("notSynced"));
		if (this.syncing) throw new Error(t("alreadyRunning"));
		this.syncing = true;
		this.setStatus("sync");
		try {
			const { engine, finish } = await this.makeEngine(this.api());
			const r = await engine.pullFile(path);
			finish();
			this.setStatus("ok", fmt("LT"));
			return r;
		} catch (e) {
			this.setStatus("error");
			throw e;
		} finally {
			this.syncing = false;
			this.refreshBadges();
			this.scheduler.finished();
		}
	}

	/** Every conflict copy in the vault, newest first. */
	listConflicts(): ConflictCopy[] {
		const out: ConflictCopy[] = [];
		for (const f of this.app.vault.getFiles()) {
			const c = parseConflictName(f.path);
			if (c) out.push({ copy: f, main: this.app.vault.getFileByPath(c.original), original: c.original, device: c.device });
		}
		return out.sort((a, b) => b.copy.stat.mtime - a.copy.stat.mtime);
	}

	private progress(done: number, total: number) {
		if (!total) return;
		this.setStatus("sync", `${done}/${total}`);
		// Phones have no status bar: show a live notice for bigger syncs.
		if (Platform.isMobile && total >= 20 && this.settings.notices !== "none") {
			const msg = t("progress", { done, total });
			if (!this.progressNotice) this.progressNotice = new Notice(msg, 0);
			else this.progressNotice.setMessage(msg);
		}
	}

	async sync(reason: SyncReason): Promise<void> {
		if (!this.isConfigured()) {
			if (reason === "manual") new Notice(t("notConfigured"));
			return;
		}
		if (reason !== "manual") {
			if (this.settings.paused) return;
			if (this.settings.wifiOnly && this.onCellular()) {
				this.log(`auto sync (${reason}) skipped: mobile data`);
				return;
			}
		}
		if (this.syncing) {
			this.scheduler.queue();
			if (reason === "manual") new Notice(t("alreadyRunning"));
			return;
		}
		this.syncing = true;
		this.setStatus("sync");
		if (reason !== "change") this.scheduler.startingFullSync();
		const revision = this.revision;
		const started = Date.now();
		this.log(`— sync (${reason})`);
		try {
			const s = this.settings;
			const api = this.api();
			if (reason !== "change") await this.checkServer(api);
			const { engine, finish } = await this.makeEngine(api);
			const result = await engine.run(reason === "change");
			finish();

			if ((result.retry || result.transient) && !result.postponed) this.scheduler.retry();
			else if (reason !== "change" || !result.skipped) this.scheduler.recovered();
			if (!result.errors.length && !result.deferred) {
				for (const [path, rev] of this.touched) if (rev <= revision) this.touched.delete(path);
			}
			this.lastSyncAt = Date.now();
			const secs = ((Date.now() - started) / 1000).toFixed(1);
			const parts: string[] = [];
			if (result.uploaded) parts.push(t("uploaded", { n: result.uploaded }));
			if (result.downloaded) parts.push(t("downloaded", { n: result.downloaded }));
			if (result.deletedLocal + result.deletedRemote) parts.push(t("deleted", { n: result.deletedLocal + result.deletedRemote }));
			if (result.merged) parts.push(t("merged", { n: result.merged }));
			if (result.errors.length) parts.push(t("fileErrors", { n: result.errors.length }));
			if (result.deferred) parts.push(t("pendingSync"));
			if (result.conflicts) parts.push(t("conflicts", { n: result.conflicts }));
			const changed = parts.length > 0;
			this.lastSummary = changed ? parts.join(" · ") : t("upToDate").replace(/^\S+ Seafile: /, "");
			this.log(`done in ${secs}s: ${this.lastSummary}`);

			const time = fmt("LT");
			const loud = s.notices === "all" || (reason === "manual" && s.notices !== "none");
			if (result.errors.length) {
				this.setStatus("error");
				if (s.notices !== "none") new Notice(t("fileErrors", { n: result.errors.length }) + "\n" + result.errors.slice(0, 3).join("\n"), 10000);
			} else {
				this.setStatus(result.deferred ? "idle" : "ok", result.deferred ? t("pendingSync") : time);
				if (result.deferred && loud) new Notice(this.lastSummary, 6000);
				else if (result.conflicts && s.notices !== "none") new Notice(t("conflicts", { n: result.conflicts }), 12000);
				else if (changed && loud) new Notice(`${t("synced")}\n${parts.join(" · ")}`, 5000);
				else if (!changed && reason === "manual" && s.notices !== "none") new Notice(t("upToDate"), 3000);
			}
		} catch (e) {
			const msg = (e as Error).message || String(e);
			this.lastSyncAt = Date.now();
			this.log("FAILED: " + msg);
			const status = e instanceof SeafileError ? e.status : 0;
			const offline = !status && /net::|Failed to fetch|ERR_|timed out|ENOTFOUND|ECONN|EAI_AGAIN|network/i.test(msg);
			if (offline || status === 408 || status === 429 || status >= 500) this.scheduler.retry();
			else this.scheduler.recovered();
			this.lastSummary = msg;
			this.setStatus(offline ? "offline" : "error");
			let text = t("failed", { msg });
			if (status === 401 || status === 403) text = t("authFailed");
			else if (offline) text = t("offline");
			else if (/encrypted/i.test(msg)) text = t("encrypted");
			const quiet = offline && reason !== "manual"; // don't nag on every interval while offline
			if (this.settings.notices !== "none" && !quiet) new Notice(text, 10000);
		} finally {
			this.syncing = false;
			this.progressNotice?.hide();
			this.progressNotice = null;
			this.indexReady = true;
			this.refreshBadges();
			this.scheduler.finished();
		}
	}
}

class ConfirmDeleteModal extends Modal {
	private resolve!: (v: "delete" | "restore" | "skip") => void;
	private answered = false;

	constructor(app: App, private localDel: string[], private remoteDel: string[]) {
		super(app);
	}

	ask(): Promise<"delete" | "restore" | "skip"> {
		return new Promise((res) => {
			this.resolve = res;
			this.open();
		});
	}

	onOpen() {
		const { contentEl } = this;
		this.titleEl.setText(t("delTitle"));
		const n = this.localDel.length + this.remoteDel.length;
		contentEl.createEl("p", { text: t("delIntro", { n }) });
		const list = (title: string, items: string[]) => {
			if (!items.length) return;
			contentEl.createEl("h4", { text: `${title} (${items.length})` });
			const ul = contentEl.createEl("ul");
			for (const p of items.slice(0, 15)) ul.createEl("li", { text: p });
			if (items.length > 15) ul.createEl("li", { text: t("delMore", { n: items.length - 15 }) });
		};
		list(t("delLocal"), this.localDel);
		list(t("delRemote"), this.remoteDel);
		const row = contentEl.createDiv({ cls: "modal-button-container" });
		row.createEl("button", { text: t("delNotNow") }).onclick = () => this.finish("skip");
		row.createEl("button", { text: t("delRestore"), cls: "mod-cta" }).onclick = () => this.finish("restore");
		row.createEl("button", { text: t("delConfirm"), cls: "mod-warning" }).onclick = () => this.finish("delete");
	}

	private finish(v: "delete" | "restore" | "skip") {
		this.answered = true;
		this.resolve(v);
		this.close();
	}

	onClose() {
		this.contentEl.empty();
		if (!this.answered) this.resolve("skip");
	}
}

class LogModal extends Modal {
	constructor(app: App, private lines: string[]) {
		super(app);
	}
	onOpen() {
		this.titleEl.setText(t("logTitle"));
		const pre = this.contentEl.createEl("pre", { cls: "seafile-sync-log" });
		pre.setText(this.lines.slice(-300).join("\n") || t("logEmpty"));
	}
	onClose() {
		this.contentEl.empty();
	}
}
