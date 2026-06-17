const axios = require("axios");
const fs = require("fs");
const readline = require("readline");
require("colors");

const CONFIG_PATH = process.env.MEJI_C2_CONFIG || "./config/l7.json";
const parsedTimeout = Number(process.env.MEJI_C2_TIMEOUT);
const REQUEST_TIMEOUT_MS =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 30000;
const MAX_SERVER_OUTPUT_LINES = 20;
const MAX_OUTPUT_LOG_LINES = 2000;
const GUI_PORT = Number(process.env.MEJI_C2_GUI_PORT || 3000);
const SPINNER_FRAMES = ["-", "\\", "|", "/"];
const ANSI = {
    reset: "\x1B[0m",
};
const UI = {
    screenBg: "\x1B[48;2;7;10;18m",
    panelBg: "\x1B[48;2;12;18;32m",
    panelActiveBg: "\x1B[48;2;15;24;43m",
    titleBg: "\x1B[48;2;22;33;58m",
    textFg: "\x1B[38;2;226;232;240m",
    strongFg: "\x1B[38;2;248;250;252m",
    mutedFg: "\x1B[38;2;148;163;184m",
    borderFg: "\x1B[38;2;71;85;105m",
    activeBorderFg: "\x1B[38;2;56;189;248m",
    accentFg: "\x1B[38;2;125;211;252m",
    okFg: "\x1B[38;2;74;222;128m",
    failFg: "\x1B[38;2;248;113;113m",
    warnFg: "\x1B[38;2;250;204;21m",
    commandFg: "\x1B[38;2;216;180;254m",
};

let servers = [];
let configError = "";
let lastFrame = null;
let isBroadcasting = false;
let alternateScreenActive = false;
let rl = null;
const viewState = {
    activePane: "output",
    statusScroll: 0,
    outputScroll: 0,
};

function reloadConfig() {
    try {
        if (!fs.existsSync(CONFIG_PATH)) {
            servers = [];
            configError = `Config not found: ${CONFIG_PATH}`;
            return;
        }

        const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
        if (!Array.isArray(parsed)) {
            throw new Error("config must be an array");
        }

        servers = parsed.map((server, index) => ({
            name: String(server?.name || `node-${index + 1}`),
            host: String(server?.host || ""),
        }));
        configError = "";
    } catch (err) {
        servers = [];
        configError = `Failed to read config: ${err.message}`;
    }
}

reloadConfig();

const write = (value) => process.stdout.write(value);
const stripAnsi = (value) =>
    String(value ?? "").replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");

function clearScreen() {
    if (process.stdout.isTTY) {
        write(UI.screenBg);
        readline.cursorTo(process.stdout, 0, 0);
        readline.clearScreenDown(process.stdout);
        write(ANSI.reset);
        return;
    }

    write("\n");
}

function enterAltScreen() {
    if (process.stdout.isTTY && !alternateScreenActive) {
        write("\x1B[?1049h");
        alternateScreenActive = true;
    }
}

function exitAltScreen() {
    if (process.stdout.isTTY && alternateScreenActive) {
        write("\x1B[?1049l");
        alternateScreenActive = false;
    }
}

function hideCursor() {
    if (process.stdout.isTTY) write("\x1B[?25l");
}

function showCursor() {
    if (process.stdout.isTTY) write("\x1B[?25h");
}

function getTerminalSize() {
    const rawWidth = process.stdout.columns || 120;
    const safeWidth = process.stdout.isTTY ? rawWidth - 1 : rawWidth;

    return {
        width: Math.max(40, safeWidth),
        height: Math.max(12, process.stdout.rows || 36),
    };
}

function paint(value, fg = UI.textFg, bg = UI.screenBg) {
    return `${bg}${fg}${value}${ANSI.reset}`;
}

function toneColor(tone) {
    if (tone === "ok") return UI.okFg;
    if (tone === "fail") return UI.failFg;
    if (tone === "warn") return UI.warnFg;
    if (tone === "accent") return UI.accentFg;
    if (tone === "strong") return UI.strongFg;
    if (tone === "command") return UI.commandFg;
    if (tone === "muted") return UI.mutedFg;
    return UI.textFg;
}

function fitText(value, width) {
    if (width <= 0) return "";

    const text = stripAnsi(value)
        .replace(/\r/g, "")
        .replace(/[^\x09\x20-\x7E]/g, "?")
        .replace(/\s+/g, " ")
        .trimEnd();

    if (text.length <= width) {
        return text.padEnd(width);
    }

    if (width <= 3) {
        return text.slice(0, width);
    }

    return text.slice(0, width - 3) + "...";
}

function centerText(value, width) {
    const text = stripAnsi(value)
        .replace(/\r/g, "")
        .replace(/[^\x20-\x7E]/g, "?")
        .trim();

    if (text.length >= width) {
        return fitText(text, width);
    }

    const left = Math.floor((width - text.length) / 2);
    const right = width - text.length - left;
    return " ".repeat(left) + text + " ".repeat(right);
}

function toneByStatus(status) {
    if (status === "ok") return "ok";
    if (status === "fail") return "fail";
    if (status === "waiting") return "warn";
    return "accent";
}

function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "0.0s";
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

function getCounts(states) {
    return states.reduce(
        (counts, state) => {
            if (state.status === "ok") counts.ok++;
            else if (state.status === "fail") counts.fail++;
            else if (state.status === "waiting") counts.waiting++;
            else counts.ready++;
            return counts;
        },
        { ok: 0, fail: 0, waiting: 0, ready: 0 },
    );
}

function statusRank(status) {
    if (status === "waiting") return 0;
    if (status === "fail") return 1;
    if (status === "ok") return 2;
    return 3;
}

function makeRow(text, tone = "text") {
    return { text: String(text ?? ""), tone };
}

function buildStatusRows(states, frame) {
    const counts = getCounts(states);
    const rows = [
        makeRow(
            `OK ${counts.ok}  FAIL ${counts.fail}  WAIT ${counts.waiting}  READY ${counts.ready}`,
            "strong",
        ),
    ];

    if (configError) {
        rows.push(makeRow(configError, "fail"));
    } else if (frame?.startedAt && !frame?.finishedAt) {
        rows.push(
            makeRow(`timeout ${REQUEST_TIMEOUT_MS}ms per node | waiting/fail first`, "muted"),
        );
    } else {
        rows.push(makeRow(`nodes ${states.length} | config ${CONFIG_PATH}`, "muted"));
    }

    rows.push(makeRow(""));
    const sorted = [...states].sort((a, b) => {
        const statusDelta = statusRank(a.status) - statusRank(b.status);
        return statusDelta || a.index - b.index;
    });

    sorted.forEach((state) => {
        rows.push(makeRow(formatStatusRow(state), toneByStatus(state.status)));
    });

    return rows;
}

function formatStatusRow(state) {
    if (state.status === "waiting") {
        const frame = SPINNER_FRAMES[state.frame % SPINNER_FRAMES.length];
        return `${frame} WAIT ${state.name} ${formatDuration(Date.now() - state.startedAt)}`;
    }

    if (state.status === "ok") {
        return `+ OK   ${state.name} ${formatDuration(state.duration)} ${state.summary}`;
    }

    if (state.status === "fail") {
        return `x FAIL ${state.name} ${formatDuration(state.duration)} ${state.summary}`;
    }

    return `- READY ${state.name} ${state.host}`;
}

function getOutputTone(line) {
    const clean = stripAnsi(line).trim();
    const lower = clean.toLowerCase();

    if (!clean) return "muted";
    if (clean.includes("FAIL") || lower.includes("error") || lower.includes("failed")) {
        return "fail";
    }
    if (clean.includes("OK")) return "ok";
    if (clean.startsWith("[")) return "accent";
    return "text";
}

function buildOutputRows(outputLog) {
    if (!outputLog.length) {
        return [makeRow("Output panel is ready.", "muted")];
    }

    return outputLog.map((line) => makeRow(line, getOutputTone(line)));
}

function getLayout() {
    const size = getTerminalSize();
    const frameHeight = Math.max(10, size.height - 2);
    const panelAreaHeight = Math.max(8, frameHeight - 2);
    const stacked = size.width < 92;
    const gapWidth = stacked ? 0 : 1;
    let leftWidth = size.width;
    let rightWidth = size.width;
    let statusHeight = panelAreaHeight;
    let outputHeight = panelAreaHeight;

    if (stacked) {
        outputHeight = Math.max(4, Math.ceil(panelAreaHeight * 0.58));
        statusHeight = panelAreaHeight - outputHeight;

        if (statusHeight < 4) {
            statusHeight = 4;
            outputHeight = Math.max(4, panelAreaHeight - statusHeight);
        }
    } else {
        leftWidth = Math.max(34, Math.floor((size.width - gapWidth) * 0.42));
        rightWidth = size.width - gapWidth - leftWidth;
    }

    return {
        width: size.width,
        frameHeight,
        stacked,
        gapWidth,
        leftWidth,
        rightWidth,
        statusHeight,
        outputHeight,
        statusBodyHeight: Math.max(0, statusHeight - 3),
        outputBodyHeight: Math.max(0, outputHeight - 3),
    };
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function sliceFromTop(rows, height, scroll) {
    const maxScroll = Math.max(0, rows.length - height);
    const offset = clamp(scroll, 0, maxScroll);
    const visible = rows.slice(offset, offset + height);

    while (visible.length < height) {
        visible.push(makeRow(""));
    }

    return {
        rows: visible,
        offset,
        maxScroll,
        start: offset,
        end: Math.min(offset + height, rows.length),
        total: rows.length,
    };
}

function sliceFromBottom(rows, height, scrollFromBottom) {
    const maxScroll = Math.max(0, rows.length - height);
    const offset = clamp(scrollFromBottom, 0, maxScroll);
    const start = Math.max(0, rows.length - height - offset);
    const visible = rows.slice(start, start + height);

    while (visible.length < height) {
        visible.unshift(makeRow(""));
    }

    return {
        rows: visible,
        offset,
        maxScroll,
        start,
        end: Math.min(start + height, rows.length),
        total: rows.length,
    };
}

function topScrollLabel(view) {
    if (!view.maxScroll) return "";
    return `[${view.start + 1}-${view.end}/${view.total}]`;
}

function bottomScrollLabel(view) {
    if (!view.maxScroll) return "";
    if (view.offset === 0) return `[bottom ${view.end}/${view.total}]`;
    return `[up ${view.offset}/${view.maxScroll}]`;
}

function renderBox({ title, width, height, rows, active, scrollLabel }) {
    const bg = active ? UI.panelActiveBg : UI.panelBg;
    const borderFg = active ? UI.activeBorderFg : UI.borderFg;
    const contentWidth = Math.max(0, width - 2);
    const bodyHeight = Math.max(0, height - 3);
    const headerText = `${active ? "> " : "  "}${title}${scrollLabel ? ` ${scrollLabel}` : ""}`;
    const lines = [
        paint(`+${"-".repeat(Math.max(0, width - 2))}+`, borderFg, bg),
        paint("|", borderFg, bg) +
            paint(fitText(headerText, contentWidth), active ? UI.strongFg : UI.mutedFg, bg) +
            paint("|", borderFg, bg),
    ];

    for (let i = 0; i < bodyHeight; i++) {
        const row = rows[i] || makeRow("");
        lines.push(
            paint("|", borderFg, bg) +
                paint(fitText(row.text, contentWidth), toneColor(row.tone), bg) +
                paint("|", borderFg, bg),
        );
    }

    lines.push(paint(`+${"-".repeat(Math.max(0, width - 2))}+`, borderFg, bg));
    return lines;
}

function renderFrame(frame) {
    const layout = getLayout();
    const counts = getCounts(frame.states);
    const elapsed = frame.startedAt
        ? formatDuration((frame.finishedAt || Date.now()) - frame.startedAt)
        : "idle";
    const title =
        ` MEJI C2 COMMAND CENTER | nodes ${frame.states.length}` +
        ` | ok ${counts.ok} fail ${counts.fail} wait ${counts.waiting}` +
        ` | elapsed ${elapsed}`;
    const statusRows = buildStatusRows(frame.states, frame);
    const outputRows = buildOutputRows(frame.outputLog);

    viewState.statusScroll = clamp(
        viewState.statusScroll,
        0,
        Math.max(0, statusRows.length - layout.statusBodyHeight),
    );
    viewState.outputScroll = clamp(
        viewState.outputScroll,
        0,
        Math.max(0, outputRows.length - layout.outputBodyHeight),
    );

    const statusView = sliceFromTop(
        statusRows,
        layout.statusBodyHeight,
        viewState.statusScroll,
    );
    const outputView = sliceFromBottom(
        outputRows,
        layout.outputBodyHeight,
        viewState.outputScroll,
    );
    const statusBox = renderBox({
        title: "STATUS",
        width: layout.leftWidth,
        height: layout.statusHeight,
        rows: statusView.rows,
        active: viewState.activePane === "status",
        scrollLabel: topScrollLabel(statusView),
    });
    const outputBox = renderBox({
        title: "OUTPUT",
        width: layout.rightWidth,
        height: layout.outputHeight,
        rows: outputView.rows,
        active: viewState.activePane === "output",
        scrollLabel: bottomScrollLabel(outputView),
    });
    const lines = [paint(fitText(title, layout.width), UI.strongFg, UI.titleBg)];

    if (layout.stacked) {
        lines.push(...statusBox, ...outputBox);
    } else {
        const gap = paint(" ".repeat(layout.gapWidth), UI.borderFg, UI.screenBg);
        for (let i = 0; i < layout.statusHeight; i++) {
            lines.push(`${statusBox[i]}${gap}${outputBox[i]}`);
        }
    }

    const command = frame.command ? `COMMAND > ${frame.command}` : "READY";
    const hint = isBroadcasting
        ? "running | F2 pane | PgUp/PgDn scroll"
        : "F2 pane | PgUp/PgDn scroll | F3 bottom | clear/exit";
    lines.push(
        paint(
            centerText(`${command} | ${viewState.activePane.toUpperCase()} | ${hint}`, layout.width),
            UI.commandFg,
            UI.screenBg,
        ),
    );

    while (lines.length < layout.frameHeight) {
        lines.push(paint(" ".repeat(layout.width), UI.textFg, UI.screenBg));
    }

    return lines.slice(0, layout.frameHeight).join("\n") + "\n";
}

function drawFrame(frame) {
    clearScreen();
    write(renderFrame(frame));
}

function resetScroll() {
    viewState.statusScroll = 0;
    viewState.outputScroll = 0;
}

function createIdleFrame() {
    reloadConfig();

    const states = servers.map((server, index) => ({
        ...server,
        index,
        status: "ready",
        frame: 0,
        startedAt: Date.now(),
        duration: 0,
        summary: "",
    }));

    const outputLog = configError
        ? [configError]
        : [
              "Type a command below to broadcast it to every node.",
              "Local commands: clear, exit, quit.",
          ];

    return {
        command: "",
        states,
        outputLog,
        startedAt: null,
        finishedAt: null,
    };
}

function drawIdle() {
    drawFrame(lastFrame || createIdleFrame());
}

function getPrompt() {
    const width = getTerminalSize().width;
    const promptText = "MEJI-C2 > ";
    const pad = Math.max(0, Math.floor((width - promptText.length) / 2));
    return `${UI.screenBg}${" ".repeat(pad)}${UI.commandFg}${promptText}${ANSI.reset}`;
}

function promptInput(preserveCursor = false) {
    if (!rl) return;
    rl.setPrompt(getPrompt());
    rl.prompt(preserveCursor);
}

function redrawCurrentFrame(preserveCursor = true) {
    drawFrame(lastFrame || createIdleFrame());
    if (!isBroadcasting) promptInput(preserveCursor);
}

function getActivePageSize() {
    const layout = getLayout();
    const bodyHeight =
        viewState.activePane === "status"
            ? layout.statusBodyHeight
            : layout.outputBodyHeight;

    return Math.max(1, Math.floor(bodyHeight * 0.85));
}

function scrollActivePane(direction) {
    const page = getActivePageSize();

    if (viewState.activePane === "status") {
        viewState.statusScroll += direction === "down" ? page : -page;
    } else {
        viewState.outputScroll += direction === "up" ? page : -page;
    }

    redrawCurrentFrame(true);
}

function toggleActivePane() {
    viewState.activePane = viewState.activePane === "status" ? "output" : "status";
    redrawCurrentFrame(true);
}

function jumpActivePaneToDefault() {
    if (viewState.activePane === "status") {
        viewState.statusScroll = 0;
    } else {
        viewState.outputScroll = 0;
    }

    redrawCurrentFrame(true);
}

function cleanupTerminal() {
    showCursor();
    exitAltScreen();
}

function appendOutput(outputLog, line) {
    outputLog.push(stripAnsi(line).replace(/\r/g, ""));
    if (outputLog.length > MAX_OUTPUT_LOG_LINES) {
        outputLog.splice(0, outputLog.length - MAX_OUTPUT_LOG_LINES);
    }
}

function appendServerOutput(outputLog, state, rawOutput) {
    appendOutput(outputLog, `[${state.name}] OK ${formatDuration(state.duration)}`);

    const lines = String(rawOutput || "")
        .trim()
        .split("\n")
        .map((line) => line.trimEnd())
        .filter(Boolean);

    const visibleLines = lines.slice(0, MAX_SERVER_OUTPUT_LINES);
    if (!visibleLines.length) {
        appendOutput(outputLog, "  OK");
    } else {
        visibleLines.forEach((line) => appendOutput(outputLog, `  ${line}`));
    }

    if (lines.length > visibleLines.length) {
        appendOutput(outputLog, `  ... ${lines.length - visibleLines.length} more lines`);
    }

    appendOutput(outputLog, "");
}

function getServerUrl(host) {
    const cleanHost = String(host || "").trim().replace(/\/+$/, "");
    if (!cleanHost) throw new Error("empty host");
    return `${cleanHost}/`;
}

function normalizeError(err) {
    if (err?.code === "ERR_CANCELED" || err?.name === "CanceledError") {
        return `timeout after ${REQUEST_TIMEOUT_MS}ms`;
    }

    if (err?.response?.status) {
        return `HTTP ${err.response.status}`;
    }

    if (err?.code) {
        return `${err.code}: ${err.message}`;
    }

    return err?.message || "unknown error";
}

async function sendCommand(server, command) {
    const controller =
        typeof AbortController === "undefined" ? null : new AbortController();
    const timeout = controller
        ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        : null;

    try {
        const options = {
            timeout: REQUEST_TIMEOUT_MS,
            validateStatus: () => true,
        };

        if (controller) options.signal = controller.signal;

        const response = await axios.post(getServerUrl(server.host), { command }, options);
        if (response.status < 200 || response.status >= 300) {
            const message =
                response.data?.error ||
                response.data?.message ||
                response.statusText ||
                "request failed";
            throw new Error(`HTTP ${response.status}: ${message}`);
        }

        return response.data?.output ?? "";
    } finally {
        if (timeout) clearTimeout(timeout);
    }
}

function resolveTargets(target) {
    reloadConfig();

    if (configError) {
        throw new Error(configError);
    }

    const selected = String(target || "all").trim();
    if (!selected || selected.toLowerCase() === "all") {
        return servers;
    }

    const names = selected
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean);
    const picked = servers.filter((server) => names.includes(server.name.toLowerCase()));

    if (!picked.length) {
        throw new Error(`Target not found: ${selected}`);
    }

    return picked;
}

function createGuiHtml() {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MEJI C2 GUI</title>
<style>
:root{color-scheme:dark;--bg:#070a12;--panel:#0d1320;--panel2:#111a2b;--line:#263449;--text:#e5edf7;--muted:#8ea0b7;--accent:#38bdf8;--ok:#4ade80;--fail:#f87171;--warn:#facc15}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,Arial,sans-serif;height:100vh;overflow:hidden}
button,input,select{font:inherit}button{border:1px solid var(--line);background:#142033;color:var(--text);padding:10px 14px;border-radius:6px;cursor:pointer}button:hover{border-color:var(--accent)}button.primary{background:#075985;border-color:#0ea5e9}button.danger{background:#3b1218;border-color:#7f1d1d}
.app{height:100vh;display:grid;grid-template-rows:auto 1fr auto}.top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 18px;background:#0a1020;border-bottom:1px solid var(--line)}
.brand{font-weight:800;letter-spacing:.04em}.stats{display:flex;gap:10px;flex-wrap:wrap;color:var(--muted)}.pill{border:1px solid var(--line);border-radius:999px;padding:4px 10px;background:#0c1525}.ok{color:var(--ok)}.fail{color:var(--fail)}.warn{color:var(--warn)}.accent{color:var(--accent)}
.main{display:grid;grid-template-columns:310px 1fr;min-height:0}.sidebar{border-right:1px solid var(--line);background:var(--panel);display:grid;grid-template-rows:auto 1fr;min-height:0}
.side-head{padding:14px;border-bottom:1px solid var(--line);display:grid;gap:10px}.nodes{overflow:auto;padding:8px}.node{width:100%;text-align:left;margin:4px 0;background:#0b1220;display:grid;gap:3px}.node.active{border-color:var(--accent);background:#0f2334}.node small{color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.content{display:grid;grid-template-rows:1fr 220px;min-width:0;min-height:0}.console-wrap{display:grid;grid-template-columns:1fr 1fr;min-height:0}.panel{min-width:0;min-height:0;display:grid;grid-template-rows:auto 1fr;background:var(--panel2);border-right:1px solid var(--line)}
.panel:last-child{border-right:0}.panel h2{font-size:13px;margin:0;padding:10px 12px;border-bottom:1px solid var(--line);color:var(--muted);font-weight:700}.log{overflow:auto;padding:12px;font:13px/1.45 Consolas,ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word}
.line{padding:1px 0}.line .time{color:#64748b}.line .name{color:var(--accent)}.line.ok{color:var(--ok)}.line.fail{color:var(--fail)}.line.warn{color:var(--warn)}.line.muted{color:var(--muted)}
.composer{border-top:1px solid var(--line);background:#0a1020;padding:12px;display:grid;grid-template-columns:180px 1fr auto auto;gap:10px;align-items:center}select,input{width:100%;border:1px solid var(--line);background:#09111f;color:var(--text);border-radius:6px;padding:10px 12px;outline:none}input:focus,select:focus{border-color:var(--accent)}
@media(max-width:900px){.main{grid-template-columns:1fr}.sidebar{display:none}.console-wrap{grid-template-columns:1fr}.content{grid-template-rows:1fr 230px}.composer{grid-template-columns:1fr}.panel:nth-child(2){display:none}}
</style>
</head>
<body>
<div class="app">
  <header class="top"><div class="brand">MEJI C2 GUI</div><div class="stats"><span class="pill" id="ws">WS connecting</span><span class="pill" id="nodeCount">nodes 0</span><span class="pill" id="jobState">idle</span></div></header>
  <main class="main">
    <aside class="sidebar"><div class="side-head"><select id="target"></select><button id="refresh">Refresh Nodes</button></div><div class="nodes" id="nodes"></div></aside>
    <section class="content">
      <div class="console-wrap">
        <section class="panel"><h2>Selected Console</h2><div class="log" id="selectedLog"></div></section>
        <section class="panel"><h2>All Server Console</h2><div class="log" id="allLog"></div></section>
      </div>
      <form class="composer" id="form"><select id="mobileTarget"></select><input id="command" autocomplete="off" placeholder="command untuk selected zed atau all"><button class="primary" type="submit">Send</button><button class="danger" type="button" id="clear">Clear</button></form>
    </section>
  </main>
</div>
<script>
const $=id=>document.getElementById(id);
let servers=[], selected='all', logs={all:[]};
const maxLines=1200;
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function stamp(){return new Date().toLocaleTimeString()}
function addLog(name,msg,tone=''){
  const key=name||'all'; logs[key]=logs[key]||[];
  const line={time:stamp(),name:key,msg:String(msg||''),tone};
  logs[key].push(line); if(logs[key].length>maxLines)logs[key].splice(0,logs[key].length-maxLines);
  if(key!=='all'){logs.all=logs.all||[];logs.all.push(line);if(logs.all.length>maxLines)logs.all.splice(0,logs.all.length-maxLines)}
  renderLogs();
}
function renderLog(el,items){el.innerHTML=(items||[]).map(l=>'<div class="line '+esc(l.tone)+'"><span class="time">['+esc(l.time)+']</span> <span class="name">'+esc(l.name)+'</span> '+esc(l.msg)+'</div>').join('');el.scrollTop=el.scrollHeight}
function renderLogs(){renderLog($('selectedLog'),logs[selected]||[]);renderLog($('allLog'),logs.all||[])}
function setSelected(name){selected=name;$('target').value=name;$('mobileTarget').value=name;document.querySelectorAll('.node').forEach(n=>n.classList.toggle('active',n.dataset.name===name));renderLogs()}
function renderNodes(){
  const opts=['<option value="all">all</option>'].concat(servers.map(s=>'<option value="'+esc(s.name)+'">'+esc(s.name)+'</option>')).join('');
  $('target').innerHTML=opts;$('mobileTarget').innerHTML=opts;$('nodeCount').textContent='nodes '+servers.length;
  $('nodes').innerHTML=servers.map(s=>'<button type="button" class="node" data-name="'+esc(s.name)+'"><b>'+esc(s.name)+'</b><small>'+esc(s.host)+'</small></button>').join('');
  document.querySelectorAll('.node').forEach(n=>n.onclick=()=>setSelected(n.dataset.name));
  if(!logs.all.length)addLog('all','GUI ready. pilih zed atau all, lalu kirim command.','muted');
  setSelected(servers.some(s=>s.name===selected)?selected:'all');
}
async function loadServers(){const r=await fetch('/api/servers');const data=await r.json();servers=data.servers||[];renderNodes();if(data.error)addLog('all',data.error,'fail')}
function connect(){
  const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host);
  ws.onopen=()=>{$('ws').textContent='WS online';$('ws').className='pill ok'};
  ws.onclose=()=>{$('ws').textContent='WS offline';$('ws').className='pill fail';setTimeout(connect,1200)};
  ws.onmessage=e=>{const ev=JSON.parse(e.data); if(ev.type==='job'){$('jobState').textContent=ev.message;$('jobState').className='pill '+(ev.tone||'')} if(ev.type==='log')addLog(ev.server,ev.message,ev.tone)};
}
$('target').onchange=e=>setSelected(e.target.value);$('mobileTarget').onchange=e=>setSelected(e.target.value);$('refresh').onclick=loadServers;
$('clear').onclick=()=>{logs={all:[]};servers.forEach(s=>logs[s.name]=[]);addLog('all','Console cleared.','muted')};
$('form').onsubmit=async e=>{e.preventDefault();const command=$('command').value.trim();if(!command)return;const target=$('mobileTarget').value||selected;addLog('all','> '+command+' @ '+target,'accent');$('command').value='';const r=await fetch('/api/command',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command,target})});const data=await r.json();if(!r.ok)addLog('all',data.error||'request failed','fail')};
loadServers();connect();
</script>
</body>
</html>`;
}

function startGui() {
    const express = require("express");
    const http = require("http");
    const WebSocket = require("ws");
    const app = express();
    const server = http.createServer(app);
    const wss = new WebSocket.Server({ server });

    app.use(express.json({ limit: "256kb" }));

    const emit = (event) => {
        const payload = JSON.stringify(event);
        wss.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) client.send(payload);
        });
    };

    app.get("/", (_req, res) => {
        res.type("html").send(createGuiHtml());
    });

    app.get("/api/servers", (_req, res) => {
        reloadConfig();
        res.json({ servers, error: configError });
    });

    app.post("/api/command", async (req, res) => {
        const command = String(req.body?.command || "").trim();
        const target = String(req.body?.target || "all").trim() || "all";

        if (!command) {
            return res.status(400).json({ error: "command is required" });
        }

        let targets;
        try {
            targets = resolveTargets(target);
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }

        res.json({ status: "queued", target, count: targets.length });

        emit({
            type: "job",
            message: `running ${command} @ ${target}`,
            tone: "warn",
        });

        const startedAt = Date.now();
        let ok = 0;
        let fail = 0;

        await Promise.allSettled(
            targets.map(async (serverInfo) => {
                emit({
                    type: "log",
                    server: serverInfo.name,
                    message: `RUN ${command}`,
                    tone: "accent",
                });

                const requestStartedAt = Date.now();
                try {
                    const rawOutput = await sendCommand(serverInfo, command);
                    ok++;
                    const duration = formatDuration(Date.now() - requestStartedAt);
                    emit({
                        type: "log",
                        server: serverInfo.name,
                        message: `OK ${duration}`,
                        tone: "ok",
                    });

                    const lines = String(rawOutput || "OK")
                        .trim()
                        .split("\n")
                        .map((line) => line.trimEnd())
                        .filter(Boolean)
                        .slice(0, MAX_SERVER_OUTPUT_LINES);

                    lines.forEach((line) =>
                        emit({
                            type: "log",
                            server: serverInfo.name,
                            message: line,
                            tone: "",
                        }),
                    );
                } catch (err) {
                    fail++;
                    emit({
                        type: "log",
                        server: serverInfo.name,
                        message: `FAIL ${normalizeError(err)}`,
                        tone: "fail",
                    });
                }
            }),
        );

        emit({
            type: "job",
            message: `done ok ${ok} fail ${fail} ${formatDuration(Date.now() - startedAt)}`,
            tone: fail ? "fail" : "ok",
        });
    });

    server.listen(GUI_PORT, "0.0.0.0", () => {
        console.log(`MEJI C2 GUI running on http://localhost:${GUI_PORT}`.cyan);
        console.log(`Config: ${CONFIG_PATH}`.gray);
        console.log("Mode CLI: node cnc.js -cli".gray);
    });
}

async function broadcast(command) {
    reloadConfig();
    resetScroll();
    viewState.activePane = "output";

    const startedAt = Date.now();
    const states = servers.map((server, index) => ({
        ...server,
        index,
        status: "waiting",
        frame: 0,
        startedAt,
        duration: 0,
        summary: "queued",
    }));
    const outputLog = [];

    const frame = {
        command,
        states,
        outputLog,
        startedAt,
        finishedAt: null,
    };

    lastFrame = frame;

    if (configError || !states.length) {
        appendOutput(outputLog, configError || "No nodes loaded from config.");
        frame.finishedAt = Date.now();
        drawFrame(frame);
        return;
    }

    hideCursor();
    drawFrame(frame);

    const ticker = setInterval(() => {
        states.forEach((state) => {
            if (state.status === "waiting") state.frame++;
        });
        drawFrame(frame);
    }, 250);

    const tasks = states.map(async (state) => {
        const requestStartedAt = Date.now();

        try {
            const rawOutput = await sendCommand(state, command);
            state.duration = Date.now() - requestStartedAt;
            const firstLine = String(rawOutput || "").trim().split("\n")[0] || "OK";
            state.summary = firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
            state.status = "ok";
            appendServerOutput(outputLog, state, rawOutput);
        } catch (err) {
            state.duration = Date.now() - requestStartedAt;
            state.summary = normalizeError(err);
            state.status = "fail";
            appendOutput(outputLog, `[${state.name}] FAIL ${state.summary}`);
            appendOutput(outputLog, "");
        }

        drawFrame(frame);
    });

    try {
        await Promise.allSettled(tasks);
    } finally {
        clearInterval(ticker);
        frame.finishedAt = Date.now();
        drawFrame(frame);
        showCursor();
    }
}

function startCli() {
    enterAltScreen();
    drawIdle();

    rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: process.stdout.isTTY,
    });

    readline.emitKeypressEvents(process.stdin, rl);

    process.stdin.on("keypress", (_value, key = {}) => {
        if (key.ctrl && key.name === "c") {
            cleanupTerminal();
            console.log("\nMeji C2 Offline.".red);
            process.exit(0);
        }

        if (key.name === "f2") {
            toggleActivePane();
            return;
        }

        if (key.name === "f3") {
            jumpActivePaneToDefault();
            return;
        }

        if (key.name === "pageup") {
            scrollActivePane("up");
            return;
        }

        if (key.name === "pagedown") {
            scrollActivePane("down");
        }
    });

    process.stdout.on("resize", () => {
        redrawCurrentFrame(true);
    });

    promptInput();

    rl.on("line", async (line) => {
        const input = line.trim();

        if (isBroadcasting) {
            promptInput();
            return;
        }

        if (!input) {
            promptInput();
            return;
        }

        const command = input.toLowerCase();

        if (command === "exit" || command === "quit") {
            cleanupTerminal();
            console.log("\nClosing Meji C2...".yellow);
            process.exit(0);
        }

        if (command === "clear") {
            lastFrame = null;
            resetScroll();
            drawIdle();
            promptInput();
            return;
        }

        isBroadcasting = true;
        rl.pause();

        try {
            await broadcast(input);
        } finally {
            isBroadcasting = false;
            rl.resume();
            promptInput();
        }
    }).on("close", () => {
        cleanupTerminal();
        console.log("\nMeji C2 Offline.".red);
        process.exit(0);
    });

    process.on("SIGINT", () => {
        cleanupTerminal();
        console.log("\nMeji C2 Offline.".red);
        process.exit(0);
    });

    process.on("exit", () => {
        cleanupTerminal();
    });
}

function printUsage() {
    console.log("Usage: node cnc.js [-cli|-gui]".cyan);
    console.log("  -cli  terminal command center (default)".gray);
    console.log("  -gui  web GUI on http://localhost:3000".gray);
}

const modeArg = process.argv.slice(2).find((arg) => arg === "-cli" || arg === "-gui" || arg === "--help" || arg === "-h");

if (modeArg === "-gui") {
    startGui();
} else if (modeArg === "--help" || modeArg === "-h") {
    printUsage();
} else {
    startCli();
}
