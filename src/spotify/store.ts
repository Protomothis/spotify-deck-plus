import streamDeck from "@elgato/streamdeck";

import { adoptLocalDevice, artUrl, describeError, library, onDeviceStatus, player, queue, type Playback, type Track } from "./api";
import { prefetchArt } from "../render";
import { isLoggedIn, NotLoggedInError, onAuthChanged } from "./auth";
import { t } from "../i18n";

export type PlayerState = {
	loggedIn: boolean;
	playback?: Playback;
	/** Whether the current track is in Liked Songs (undefined = unknown). */
	liked?: boolean;
	error?: string;
	/** Epoch ms when playback was fetched (used to interpolate progress). */
	fetchedAt: number;
};

type Listener = (s: PlayerState) => void;

/** Cover sizes drawn for the current track (play key, playback dial), prefetched for the next one. */
const COVER_SIZES = [300, 64];
/** How long an optimistic skip wins over polls that still report the old track. */
const SKIP_HOLD_MS = 3000;

/**
 * What a skip in `dir` will show: the next queued track, the previously played one, or "restart"
 * (previous after 3 s starts the track over). Undefined when it can't be predicted. Exported for tests.
 */
export function predictSkip(progress: number, dir: 1 | -1, upNext?: Track, previous?: Track): Track | "restart" | undefined {
	if (dir < 0) return progress > 3000 ? "restart" : previous;
	return upNext;
}

/** Poll intervals (ms). Faster right after the user touches something, slower when idle. */
export const POLL = {
	active: 1000,
	playing: 3000,
	paused: 6000,
	idle: 15000,
	/** How long "active" lasts after the last interaction. */
	activeWindow: 15000,
};

/** Picks the next poll delay for the given state. Exported for tests. */
export function pollDelay(s: PlayerState, now: number, lastActivity: number, progress: number): number {
	if (now - lastActivity < POLL.activeWindow) return POLL.active;
	const p = s.playback;
	if (!s.loggedIn || !p) return POLL.idle;
	if (!p.is_playing) return POLL.paused;
	// Refresh right after the current track ends so the next one shows up promptly.
	const remaining = (p.item?.duration_ms ?? Infinity) - progress;
	return Math.max(500, Math.min(POLL.playing, remaining + 300));
}

/**
 * Single shared poller for `/me/player`, so a deck full of actions costs one request per tick.
 * Polling only runs while at least one action is visible, and adapts its interval to the state
 * (see {@link pollDelay}).
 */
class PlayerStore {
	state: PlayerState = { loggedIn: false, fetchedAt: 0 };
	private listeners = new Set<Listener>();
	private timer?: NodeJS.Timeout;
	private nextAt = 0;
	private lastActivity = 0;
	private inFlight = false;
	private likedFor?: string;
	/** The track Spotify will play next, and the one played before the current track. */
	private upNext?: Track;
	private previous?: Track;
	/** The last track Spotify itself reported. */
	private confirmed?: Track;
	private queueFor?: string;
	/** After an optimistic skip: ignore polls that still show `from` until `until`. */
	private hold?: { from: string; until: number };
	/** Shown instead of "no device" while the local app is being started. */
	private deviceStatus?: string;

	constructor() {
		onAuthChanged(() => void this.refresh());
		onDeviceStatus((msg) => {
			this.deviceStatus = msg;
			if (msg) this.patch((s) => (s.error = msg));
			else this.refreshSoon(0);
		});
	}

	subscribe(fn: Listener): () => void {
		this.listeners.add(fn);
		fn(this.state);
		if (this.listeners.size === 1) void this.refresh();
		return () => {
			this.listeners.delete(fn);
			if (this.listeners.size === 0) {
				clearTimeout(this.timer);
				this.timer = undefined;
			}
		};
	}

	/** Current playback position, interpolated since the last fetch. */
	progress(): number {
		const p = this.state.playback;
		if (!p?.progress_ms) return 0;
		const elapsed = p.is_playing ? Date.now() - this.state.fetchedAt : 0;
		return Math.min(p.progress_ms + elapsed, p.item?.duration_ms ?? Infinity);
	}

	/** Apply an optimistic local change and notify immediately. */
	patch(fn: (s: PlayerState) => void): void {
		fn(this.state);
		this.emit();
	}

	/**
	 * Shows the track a skip will land on right away, before Spotify confirms it. Polls that still
	 * report the old track are ignored for a moment so the display doesn't jump back.
	 */
	skip(dir: 1 | -1): void {
		const pb = this.state.playback;
		const from = pb?.item;
		if (!pb || !from) return;
		const next = predictSkip(this.progress(), dir, this.upNext, this.previous);
		if (!next) return;
		this.patch((s) => {
			s.playback!.progress_ms = 0;
			s.fetchedAt = Date.now();
			if (next === "restart") return;
			s.playback!.item = next;
			s.liked = undefined;
		});
		if (next === "restart") return;
		this.hold = { from: from.uri, until: Date.now() + SKIP_HOLD_MS };
		// Unknown until Spotify reports the new queue.
		this.upNext = undefined;
	}

	/** Loads what plays next and prefetches its cover. */
	private loadUpNext(uri: string): void {
		this.queueFor = uri;
		queue()
			.then(({ queue: q }) => {
				if (this.queueFor !== uri) return;
				this.upNext = q[0];
				prefetchArt(COVER_SIZES.map((px) => artUrl(this.upNext, px)));
			})
			.catch(() => undefined);
	}

	/** Re-fetch shortly (after a command, Spotify needs a moment to reflect it). */
	refreshSoon(delay = 500): void {
		this.schedule(delay, true);
	}

	/** Marks user interaction: polls quickly for a while so the deck feels live. */
	activity(): void {
		this.lastActivity = Date.now();
		this.schedule(POLL.active);
	}

	/** Schedules the next poll in `delay` ms, unless one is already due sooner (or `force`). */
	private schedule(delay: number, force = false): void {
		if (!this.listeners.size && !force) return;
		const at = Date.now() + delay;
		if (this.timer && !force && this.nextAt <= at) return;
		clearTimeout(this.timer);
		this.nextAt = at;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.refresh();
		}, delay);
	}

	async refresh(): Promise<void> {
		if (this.inFlight) return;
		this.inFlight = true;
		try {
			if (!(await isLoggedIn())) {
				this.state = { loggedIn: false, fetchedAt: Date.now(), error: t("notLoggedIn") };
				return;
			}
			const playback = (await player.get()) ?? undefined;
			const uri = playback?.item?.uri;
			if (this.hold && Date.now() < this.hold.until && uri === this.hold.from) {
				// Spotify hasn't switched yet; keep showing the optimistic track and ask again soon.
				this.schedule(300, true);
				return;
			}
			this.hold = undefined;
			if (uri && uri !== this.confirmed?.uri) {
				// The track changed: remember the one before it and look up what plays next.
				if (this.confirmed) this.previous = this.confirmed;
				this.confirmed = playback!.item!;
				this.loadUpNext(uri);
			}
			if (!playback) {
				adoptLocalDevice()
					.then((adopted) => adopted && this.refreshSoon(800))
					.catch((e) => streamDeck.logger.warn("adopt local device failed", e));
			}
			const trackId = playback?.item?.id ?? undefined;
			let liked = this.state.liked;
			if (trackId !== this.likedFor) {
				this.likedFor = trackId;
				liked = undefined;
				if (playback?.item && playback.currently_playing_type === "track") {
					liked = await library.isSaved(playback.item).catch(() => undefined);
				}
			}
			this.state = { loggedIn: true, playback, liked, fetchedAt: Date.now(), error: playback ? undefined : (this.deviceStatus ?? t("noPlayback")) };
		} catch (e) {
			if (e instanceof NotLoggedInError) {
				this.state = { loggedIn: false, fetchedAt: Date.now(), error: t("notLoggedIn") };
			} else {
				streamDeck.logger.warn("player refresh failed", e);
				this.state = { ...this.state, error: describeError(e) };
			}
		} finally {
			this.inFlight = false;
			this.emit();
			if (this.listeners.size && !this.timer) this.schedule(pollDelay(this.state, Date.now(), this.lastActivity, this.progress()));
		}
	}

	private emit(): void {
		for (const fn of this.listeners) {
			try {
				fn(this.state);
			} catch (e) {
				streamDeck.logger.error("listener failed", e);
			}
		}
	}
}

export const store = new PlayerStore();

/**
 * Runs a player command, surfacing errors as a short alert and refreshing state afterwards.
 * Returns false when the command failed.
 */
export async function command(fn: () => Promise<unknown>, onError?: (msg: string) => void): Promise<boolean> {
	store.activity();
	try {
		await fn();
		store.refreshSoon();
		return true;
	} catch (e) {
		const msg = describeError(e);
		streamDeck.logger.warn("command failed", msg);
		onError?.(msg);
		store.refreshSoon(0);
		return false;
	}
}
