import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

// ── Fixed layout ──────────────────────────────────────────────────────────────
const TRAIN_X       = 2;
const N_CARS        = 8;         // single-unit car count
const PARTIAL_ENTRY = 8;         // chars of train that overlap the station when docked
const POLE_SPACING  = 12;

const STATION_W   = 20;
const STATION_CAT = "..--====[*]====---.."
const STATION_TOP = "||  |          |  ||"
const STATION_BOT = "||__|__________|__||"

// ── Background world ──────────────────────────────────────────────────────────
const CHUNK_SIZE = 14;
const TREE_PROB  = 12;  // % per chunk → ~1 tree / 117 wu
const COW_PROB   = 15;  // % per chunk → ~1 cow  /  93 wu

// ── Timing ────────────────────────────────────────────────────────────────────
const INTERVAL_MS   = 80;
const SPEED_BG      = 2;
const SPEED_STATION = SPEED_BG;

// ── Configurable options ──────────────────────────────────────────────────────
let optMultiUnit = false;  // two-unit TGV with >< coupling
let optRain      = false;  // rainfall effect

// ── Rain (screen-space, independent of background scroll) ─────────────────────
// Each drop cycles: row0 '  →  row1 |  →  row2 ,  →  hidden (6 frames)
const RAIN_CYCLE = 9;   // total frames per drop lifecycle
const MAX_DROPS  = 18;
let rainDrops: Array<{ col: number; phase: number }> = [];

function initRain(width: number): void {
	rainDrops = Array.from({ length: MAX_DROPS }, () => ({
		col:   Math.floor(Math.random() * width),
		phase: Math.floor(Math.random() * RAIN_CYCLE),  // stagger initial phases
	}));
}

function tickRain(width: number): void {
	for (const d of rainDrops) {
		d.phase = (d.phase + 1) % RAIN_CYCLE;
		if (d.phase === 0) d.col = Math.floor(Math.random() * width);
	}
}

// ── Dynamic train geometry ────────────────────────────────────────────────────
function trainWidth(): number {
	// single: / + 8×car + \  = 26
	// multi:  / + 8×car + \/ + 8×car + \ = 52  (two full units, \/ coupling)
	return optMultiUnit ? 1 + N_CARS * 3 + 2 + N_CARS * 3 + 1 : 1 + N_CARS * 3 + 1;
}

function pantCols(): number[] {
	// car 5 of unit 1 = TRAIN_X + 14 (the = inside [=] at body index 14)
	// car 5 of unit 2 = TRAIN_X + 1 + N_CARS*3 + 2 + 13 = TRAIN_X + 40
	return optMultiUnit
		? [TRAIN_X + 14, TRAIN_X + 1 + N_CARS * 3 + 2 + 13]
		: [TRAIN_X + 14];
}

function stationTargetX(): number {
	return TRAIN_X + trainWidth() - PARTIAL_ENTRY;
}

function buildTrainBody(moving: boolean): string {
	const car = moving ? "[=]" : "[_]";
	return optMultiUnit
		? `/${car.repeat(N_CARS)}\\/` + `${car.repeat(N_CARS)}\\`
		: `/${car.repeat(N_CARS)}\\`;
}

function buildTrainRoof(): string {
	// 1 leading space (above the / nose) + underscores above cars
	// multi: gap of 2 spaces above the \/ coupling (no roof over the noses there)
	if (optMultiUnit) {
		return " " + "_".repeat(N_CARS * 3) + "  " + "_".repeat(N_CARS * 3);
	}
	return " " + "_".repeat(N_CARS * 3);
}

// ── Fast deterministic hash ───────────────────────────────────────────────────
function hash32(n: number): number {
	let x = (n ^ (n >>> 16)) >>> 0;
	x = Math.imul(x, 0x45d9f3b) >>> 0;
	x = (x ^ (x >>> 16)) >>> 0;
	return x;
}

type State = "idle" | "running" | "arriving";
type Seg   = { start: number; text: string; color: string };

// ── Layered cell renderer ─────────────────────────────────────────────────────
function renderLayered(
	width:  number,
	fill:   { ch: string; color: string },
	layers: Seg[][],
	fg:     (c: string, t: string) => string,
): string {
	const cells: { ch: string; color: string }[] =
		Array.from({ length: width }, () => ({ ...fill }));
	for (const layer of layers)
		for (const seg of layer)
			for (let i = 0; i < seg.text.length; i++) {
				const col = seg.start + i;
				if (col >= 0 && col < width)
					cells[col] = { ch: seg.text[i]!, color: seg.color };
			}
	let out = "", i = 0;
	while (i < width) {
		const color = cells[i]!.color;
		let batch = "";
		while (i < width && cells[i]!.color === color) { batch += cells[i]!.ch; i++; }
		out += color ? fg(color, batch) : batch;
	}
	return out;
}

// ── Background + rain segment builder ────────────────────────────────────────
function buildBgSegs(row: "cat" | "mid" | "gnd", bgOffset: number, width: number): Seg[] {
	const segs: Seg[] = [];

	// Catenary poles span all 3 rows
	for (let col = 0; col < width; col++)
		if ((col + bgOffset) % POLE_SPACING === 0)
			segs.push({ start: col, text: "|", color: "dim" });

	if (row !== "cat") {
		// Trees and cows (world-space, scroll with bgOffset)
		const firstC = Math.floor(bgOffset / CHUNK_SIZE) - 1;
		const lastC  = Math.ceil((bgOffset + width) / CHUNK_SIZE) + 1;
		for (let c = firstC; c <= lastC; c++) {
			const roll     = hash32(c) % 100;
			const xInChunk = hash32(c * 2654435761) % Math.max(1, CHUNK_SIZE - 4); // -4 for widest element (forest)
			const screenX  = c * CHUNK_SIZE + xInChunk - bgOffset;
			if (roll < TREE_PROB) {
				// Pick one of four shapes per chunk (second independent hash)
				const treeType = hash32(c * 2246822519 + 1) % 4;
				if (treeType === 0) {
					// Pine: /\ over ||
					if (row === "mid") segs.push({ start: screenX, text: "/\\",    color: "success" });
					if (row === "gnd") segs.push({ start: screenX, text: "||",     color: "success" });
				} else if (treeType === 1) {
					// Christmas tree: /\ over /\
					if (row === "mid") segs.push({ start: screenX, text: "/\\",    color: "success" });
					if (row === "gnd") segs.push({ start: screenX, text: "/\\",    color: "success" });
				} else if (treeType === 2) {
					// Round: 0 over |
					if (row === "mid") segs.push({ start: screenX, text: "0",      color: "success" });
					if (row === "gnd") segs.push({ start: screenX, text: "|",      color: "success" });
				} else {
					// Small forest: two pines side by side — /\/\ over ||||
					if (row === "mid") segs.push({ start: screenX, text: "/\\/\\", color: "success" });
					if (row === "gnd") segs.push({ start: screenX, text: "||||",   color: "success" });
				}
			} else if (roll < TREE_PROB + COW_PROB) {
				if (row === "gnd") segs.push({ start: screenX, text: "nUn", color: "muted" });
			}
		}
	}

	// Rain drops (screen-space — do NOT add bgOffset)
	if (optRain && rainDrops.length > 0) {
		for (const d of rainDrops) {
			// phase 0 → cat row '   phase 1–2 → mid row |   phase 3 → gnd row ,
			if (d.phase === 0 && row === "cat")
				segs.push({ start: d.col, text: "'", color: "dim" });
			else if ((d.phase === 1 || d.phase === 2) && row === "mid")
				segs.push({ start: d.col, text: "|", color: "dim" });
			else if (d.phase === 3 && row === "gnd")
				segs.push({ start: d.col, text: ",", color: "dim" });
		}
	}

	return segs;
}

// ── Extension ─────────────────────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
	let state:          State  = "idle";
	let bgOffset:       number = 0;
	let stationScreenX: number = stationTargetX();
	let lastWidth              = 80;
	let timer: ReturnType<typeof setInterval> | undefined;
	let requestRender: (() => void) | undefined;

	const stopTimer = () => { if (timer) { clearInterval(timer); timer = undefined; } };

	const tick = () => {
		const sTarget = stationTargetX();
		switch (state) {
			case "running":
				bgOffset += SPEED_BG;
				break;
			case "arriving":
				bgOffset       += SPEED_BG;
				stationScreenX -= SPEED_STATION;
				if (stationScreenX <= sTarget) { stationScreenX = sTarget; state = "idle"; }
				break;
			case "idle":
				break;
		}
		// Rain animates regardless of train state
		if (optRain && rainDrops.length > 0) tickRain(lastWidth);
	};

	const installWidget = (ctx: ExtensionContext) => {
		ctx.ui.setStatus("train-status", undefined);

		ctx.ui.setWidget(
			"train-status",
			(tui, theme) => {
				requestRender = () => tui.requestRender();
				const fg = (c: string, t: string) => theme.fg(c, t);

				return {
					render(width: number): string[] {
						lastWidth = width;

						const sTarget = stationTargetX();
						if (state === "idle") stationScreenX = sTarget;

						const moving  = state !== "idle";
						const body    = buildTrainBody(moving);
						const roof    = buildTrainRoof();
						const pcs     = pantCols();

						const trainRoof: Seg[] = [{ start: TRAIN_X, text: roof, color: "warning" }];
						const trainBody: Seg[] = [{ start: TRAIN_X, text: body, color: "warning" }];
						const pantCat:   Seg[] = pcs.map(pc => ({ start: pc,     text: "\\", color: "accent" }));
						const pantRoof:  Seg[] = pcs.map(pc => ({ start: pc,     text: "/",  color: "accent" }));

						const sx = stationScreenX;
						const stationCat: Seg[] = [{ start: sx, text: STATION_CAT, color: "success" }];
						const stationTop: Seg[] = [{ start: sx, text: STATION_TOP, color: "success" }];
						const stationBot: Seg[] = [{ start: sx, text: STATION_BOT, color: "success" }];

						const catLine = renderLayered(width,
							{ ch: "-", color: "dim" },
							[buildBgSegs("cat", bgOffset, width), stationCat, pantCat],
							fg,
						);
						const roofLine = renderLayered(width,
							{ ch: " ", color: "" },
							[buildBgSegs("mid", bgOffset, width), stationTop, trainRoof, pantRoof],
							fg,
						);
						const bodyLine = renderLayered(width,
							{ ch: "_", color: "dim" },
							[buildBgSegs("gnd", bgOffset, width), stationBot, trainBody],
							fg,
						);

						return [
							truncateToWidth(catLine,  width, ""),
							truncateToWidth(roofLine, width, ""),
							truncateToWidth(bodyLine, width, ""),
						];
					},
					invalidate() {},
				};
			},
			{ placement: "belowEditor" },
		);

		stopTimer();
		timer = setInterval(() => { tick(); requestRender?.(); }, INTERVAL_MS);
	};

	// ── Commands ──────────────────────────────────────────────────────────────

	pi.registerCommand("train-config", {
		description: "Toggle train options: mu (multiple-unit) | rain",
		handler: async (args, ctx) => {
			const cmd = args.trim().toLowerCase();

			if (cmd === "mu" || cmd === "multiunit" || cmd === "multiple-unit") {
				optMultiUnit = !optMultiUnit;
				// Snap station to new position during idle
				if (state === "idle") stationScreenX = stationTargetX();
				ctx.ui.notify(`Multiple-unit train: ${optMultiUnit ? "ON ><" : "OFF"}`, "info");
				requestRender?.();
				return;
			}

			if (cmd === "rain") {
				optRain = !optRain;
				if (optRain && rainDrops.length === 0) initRain(lastWidth);
				ctx.ui.notify(`Rain: ${optRain ? "ON 🌧" : "OFF"}`, "info");
				requestRender?.();
				return;
			}

			// No args → show status
			ctx.ui.notify(
				`Train config:\n` +
				`  /train-config mu    — multiple-unit train  [${optMultiUnit ? "ON" : "off"}]\n` +
				`  /train-config rain  — rainfall effect      [${optRain      ? "ON" : "off"}]`,
				"info",
			);
		},
	});

	// ── Lifecycle ─────────────────────────────────────────────────────────────

	pi.on("session_start", async (_event, ctx) => { installWidget(ctx); });

	pi.on("agent_start", async () => {
		state          = "running";
		stationScreenX = lastWidth + STATION_W + 10;
		requestRender?.();
	});

	pi.on("agent_end", async () => {
		state          = "arriving";
		stationScreenX = lastWidth + 2;
		requestRender?.();
	});

	pi.on("session_shutdown", async () => {
		stopTimer();
		state         = "idle";
		requestRender = undefined;
	});
}
