import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "docs", "assets");
const cli = process.env.VECTORCRAFT_CLI || "vectorcraft-cli";

const W = 1600;
const H = 920;

const SANS = "IBM Plex Sans";
const MONO = "JetBrains Mono";

const THEMES = {
  dark: {
    bgStart: "#0A0F16",
    bgEnd: "#101826",
    gridLine: "#1E2D40",
    gridOpacity: 30,
    cardBg: "#121B27",
    cardBgAlt: "#0F1722",
    cardFocalBg: "#131F2D",
    wellBg: "#0B111A",
    border: "#223246",
    borderStrong: "#2E435E",
    emerald: "#10B981",
    emeraldBright: "#34D399",
    emeraldBg: "#0D2B24",
    emeraldBorder: "#1B6B56",
    sky: "#38BDF8",
    skyBg: "#0E2538",
    skyBorder: "#1D4E73",
    amber: "#F59E0B",
    amberBg: "#2C200B",
    amberBorder: "#785111",
    rose: "#FB7185",
    roseBg: "#2D131C",
    roseBorder: "#7D263C",
    violet: "#A78BFA",
    violetBg: "#1F1835",
    violetBorder: "#4F3B8A",
    ink: "#F1F5F9",
    secondary: "#94A3B8",
    muted: "#64748B",
    divider: "#1E2C3E",
    pillBg: "#132030",
    pillBorder: "#263A52",
    footerBg: "#0D141E",
    pngBg: "#0A0F16",
    glowOpacity: 14,
  },
  light: {
    bgStart: "#F8FAFC",
    bgEnd: "#EEF4F8",
    gridLine: "#CBD5E1",
    gridOpacity: 32,
    cardBg: "#FFFFFF",
    cardBgAlt: "#F8FAFC",
    cardFocalBg: "#FFFFFF",
    wellBg: "#F1F5F9",
    border: "#CBD5E1",
    borderStrong: "#94A3B8",
    emerald: "#059669",
    emeraldBright: "#047857",
    emeraldBg: "#ECFDF5",
    emeraldBorder: "#6EE7B7",
    sky: "#0284C7",
    skyBg: "#E0F2FE",
    skyBorder: "#7DD3FC",
    amber: "#D97706",
    amberBg: "#FEF3C7",
    amberBorder: "#FCD34D",
    rose: "#E11D48",
    roseBg: "#FFE4E6",
    roseBorder: "#FDA4AF",
    violet: "#7C3AED",
    violetBg: "#EDE9FE",
    violetBorder: "#C4B5FD",
    ink: "#0F172A",
    secondary: "#475569",
    muted: "#64748B",
    divider: "#CBD5E1",
    pillBg: "#FFFFFF",
    pillBorder: "#CBD5E1",
    footerBg: "#F1F5F9",
    pngBg: "#F8FAFC",
    glowOpacity: 9,
  },
};

function buildHero(themeName) {
  const c = THEMES[themeName];
  const steps = [];
  const expectedContainers = new Map(); // textName -> { x, y, width, height }

  const cmd = (command, params = {}) => {
    const idx = steps.length;
    steps.push({ command, params });
    return `$${idx}.id`;
  };

  const layer = (name) => cmd("layer.new", { name });
  const setName = (id, name) => cmd("object.setProps", { id, name });
  const setOpacity = (id, opacity) => cmd("object.setProps", { id, opacity });

  const paintSolid = (id, fill, stroke = "none", weight = 1, dash = null) => {
    cmd("paint.setFill", fill === "none" ? { id, none: true } : { id, color: fill });
    cmd("paint.setStroke", stroke === "none" ? { id, none: true } : { id, color: stroke });
    if (stroke !== "none") {
      cmd("stroke.set", { id, weight, cap: "round", join: "round", dash });
    }
  };

  const rect = (name, x, y, width, height, fill, stroke = "none", weight = 1, radius = 0, dash = null) => {
    const id = cmd("shape.rectangle", { x, y, width, height, radius });
    paintSolid(id, fill, stroke, weight, dash);
    setName(id, name);
    return id;
  };

  const circle = (name, cx, cy, r, fill, stroke = "none", weight = 1) => {
    const id = cmd("shape.ellipse", { x: cx - r, y: cy - r, width: r * 2, height: r * 2 });
    paintSolid(id, fill, stroke, weight);
    setName(id, name);
    return id;
  };

  const linePath = (name, d, stroke, weight = 1.6, options = {}) => {
    const id = cmd("path.create", { d });
    cmd("paint.setFill", { id, none: true });
    cmd("paint.setStroke", { id, color: stroke });
    cmd("stroke.set", {
      id,
      weight,
      cap: "round",
      join: "round",
      dash: options.dash ?? null,
      endArrow: options.arrow ? "Triangle" : null,
      arrowAlign: options.arrow ? "tip" : undefined,
    });
    if (options.opacity !== undefined) setOpacity(id, options.opacity);
    setName(id, name);
    return id;
  };

  const text = (
    name,
    value,
    x,
    y,
    size,
    color,
    { font = SANS, style = "Regular", justify = "left", tracking = 0, box = null } = {},
  ) => {
    const id = cmd("text.create", {
      x,
      y,
      text: value,
      size,
      font,
      style,
      color,
      justify,
      leadingModel: "romanBaseline",
    });
    cmd("text.setStyle", { id, tracking });
    cmd("paint.setStroke", { id, none: true });
    setName(id, name);
    if (box) expectedContainers.set(name, box);
    return id;
  };

  const badge = (name, label, x, y, width, height, bg, border, fg, fontSize = 11, dotColor = null) => {
    rect(`${name} bg`, x, y, width, height, bg, border, 1, height / 2);
    if (dotColor) {
      circle(`${name} dot`, x + 13, y + height / 2, 3, dotColor);
      text(`${name} text`, label, x + 22, y + height / 2 + fontSize * 0.35, fontSize, fg, {
        font: MONO,
        style: "Bold",
        justify: "left",
        box: { x, y, width, height },
      });
    } else {
      text(`${name} text`, label, x + width / 2, y + height / 2 + fontSize * 0.35, fontSize, fg, {
        font: MONO,
        style: "Bold",
        justify: "center",
        box: { x, y, width, height },
      });
    }
  };

  // Document setup
  cmd("file.new", {
    name: `trellis-zero-hero-${themeName}`,
    width: W,
    height: H,
    units: "Points",
    backgroundContents: "white",
    colorMode: "rgb",
  });
  cmd("file.info", {
    title: "trellis-zero — Cross-Host Project Context & DAG Task Harness",
    author: "diggerdu/trellis-zero",
    description:
      "Architecture overview of trellis-zero (tro): zero-Python, zero-embedding cross-host project context, task-level DAG scheduling, write-time context caps, and multi-agent concurrency safety under .trellis/.",
    keywords: ["trellis-zero", "coding-agent", "harness", "DAG", "TypeScript", "Pi", "Codex", "Claude Code"],
  });

  // =========================================================================
  // LAYER 01: Background Canvas, Precision Grid & Ambient Radial Glows
  // =========================================================================
  layer("01 - Background and architectural grid");

  const bgId = cmd("shape.rectangle", { x: 0, y: 0, width: W, height: H, radius: 0 });
  cmd("paint.setFill", {
    id: bgId,
    gradient: {
      kind: "linear",
      start: [0, 0],
      end: [W, H],
      stops: [
        { offset: 0, color: c.bgStart },
        { offset: 1, color: c.bgEnd },
      ],
    },
  });
  cmd("paint.setStroke", { id: bgId, none: true });
  setName(bgId, "Canvas gradient");

  const gridPaths = [];
  for (let gx = 40; gx < W; gx += 80) gridPaths.push(`M${gx} 0 L${gx} ${H}`);
  for (let gy = 40; gy < H; gy += 80) gridPaths.push(`M0 ${gy} L${W} ${gy}`);
  const gridId = cmd("path.create", { d: gridPaths.join(" ") });
  cmd("paint.setFill", { id: gridId, none: true });
  cmd("paint.setStroke", { id: gridId, color: c.gridLine });
  cmd("stroke.set", { id: gridId, weight: 0.7 });
  setOpacity(gridId, c.gridOpacity);
  setName(gridId, "Architectural grid");

  const glow1 = cmd("shape.ellipse", { x: 460, y: 80, width: 680, height: 520 });
  cmd("paint.setFill", {
    id: glow1,
    gradient: {
      kind: "radial",
      stops: [
        { offset: 0, color: c.emerald, opacity: 1 },
        { offset: 1, color: c.emerald, opacity: 0 },
      ],
    },
  });
  cmd("paint.setStroke", { id: glow1, none: true });
  setOpacity(glow1, c.glowOpacity);
  setName(glow1, "Emerald focal glow");

  const glow2 = cmd("shape.ellipse", { x: -120, y: 200, width: 520, height: 420 });
  cmd("paint.setFill", {
    id: glow2,
    gradient: {
      kind: "radial",
      stops: [
        { offset: 0, color: c.sky, opacity: 1 },
        { offset: 1, color: c.sky, opacity: 0 },
      ],
    },
  });
  cmd("paint.setStroke", { id: glow2, none: true });
  setOpacity(glow2, Math.max(5, c.glowOpacity - 4));
  setName(glow2, "Sky host glow");

  rect("Outer frame border", 12, 12, W - 24, H - 24, "none", c.border, 1.2, 16);

  // =========================================================================
  // LAYER 02: Header — Brand Monogram, Logotype, Tagline, Zero-Constraint Pills
  // =========================================================================
  layer("02 - Header and brand identity");

  const lx = 48;
  const ly = 42;
  const ls = 58;
  rect("Logo frame", lx, ly, ls, ls, c.emeraldBg, c.emerald, 1.8, 14);
  linePath("Logo trellis v1", `M${lx + 20} ${ly + 11} L${lx + 20} ${ly + 47}`, c.emerald, 1.6, { opacity: 65 });
  linePath("Logo trellis v2", `M${lx + 38} ${ly + 11} L${lx + 38} ${ly + 47}`, c.emerald, 1.6, { opacity: 65 });
  linePath("Logo trellis h1", `M${lx + 11} ${ly + 20} L${lx + 47} ${ly + 20}`, c.emerald, 1.6, { opacity: 65 });
  linePath("Logo trellis h2", `M${lx + 11} ${ly + 38} L${lx + 47} ${ly + 38}`, c.emerald, 1.6, { opacity: 65 });
  circle("Logo zero ring", lx + 29, ly + 29, 11.5, c.emeraldBg, c.emeraldBright, 2.8);
  circle("Logo node TL", lx + 20, ly + 20, 3.2, c.emeraldBright);
  circle("Logo node BR", lx + 38, ly + 38, 3.2, c.emeraldBright);

  text("Wordmark", "trellis-zero", 122, 74, 34, c.ink, { font: SANS, style: "Bold", tracking: -20 });
  badge("CLI badge", "CLI: tro", 332, 48, 88, 26, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 12);
  badge("Stack badge", "Pure TypeScript · MIT", 430, 48, 184, 26, c.pillBg, c.pillBorder, c.secondary, 11.2);

  text("Tagline", "Agents are ephemeral. Projects are continuous.", 122, 102, 16, c.emeraldBright, {
    font: SANS,
    style: "Bold",
  });
  text(
    "Subtitle",
    "Cross-host project context, task-level DAG scheduling & write-time context caps under .trellis/",
    488,
    102,
    14.5,
    c.secondary,
  );

  const pills = [
    { label: "0 Python", bg: c.emeraldBg, border: c.emeraldBorder, fg: c.emeraldBright, w: 96 },
    { label: "0 Embeddings", bg: c.emeraldBg, border: c.emeraldBorder, fg: c.emeraldBright, w: 126 },
    { label: "0 Daemon", bg: c.emeraldBg, border: c.emeraldBorder, fg: c.emeraldBright, w: 98 },
    { label: "≤ 4 KiB JSON", bg: c.skyBg, border: c.skyBorder, fg: c.sky, w: 124 },
  ];
  let px = W - 48;
  for (let i = pills.length - 1; i >= 0; i--) {
    const p = pills[i];
    px -= p.w;
    badge(`Zero pill ${i}`, p.label, px, 48, p.w, 28, p.bg, p.border, p.fg, 11.8);
    px -= 10;
  }

  linePath("Header divider", `M48 126 L${W - 48} 126`, c.divider, 1.2);

  // =========================================================================
  // LAYER 03: Inter-Column Connectors
  // =========================================================================
  layer("03 - Architecture flow connectors");

  linePath("Flow Pi to Core", "M404 265 L462 265", c.sky, 2.2, { arrow: true });
  linePath("Flow Codex to Core", "M404 399 L462 399", c.sky, 2.2, { arrow: true });
  linePath("Flow Claude to Core", "M404 533 L462 533", c.sky, 2.2, { arrow: true });
  linePath("Flow CLI to Core", "M404 686 L462 686", c.emerald, 2.2, { arrow: true });

  linePath("Flow Core to Storage read", "M1170 306 L1116 306", c.emeraldBright, 2.2, { arrow: true });
  linePath("Flow Core to Storage write", "M1114 352 L1170 352", c.emerald, 2.2, { arrow: true });
  text("Connector read label", "L0 read", 1143, 297, 10.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    justify: "center",
  });
  text("Connector write label", "locked", 1143, 371, 10.5, c.secondary, {
    font: MONO,
    style: "Regular",
    justify: "center",
  });

  linePath("Flow Core to Deja", "M1114 598 L1170 598", c.violet, 1.8, { arrow: true, dash: [5, 4] });
  linePath("Flow Migrate to Core", "M1170 708 L1116 708", c.amber, 1.8, { arrow: true, dash: [5, 4] });

  // =========================================================================
  // LAYER 04: Column 1 — Zero-Python Host Adapters (x=48..404, w=356)
  // =========================================================================
  layer("04 - Column 1 Zero-Python Hosts");

  text("Col1 kicker", "01  ZERO-PYTHON HOST ADAPTERS", 48, 160, 12.5, c.sky, {
    font: MONO,
    style: "Bold",
    tracking: 55,
  });
  text("Col1 sub", "Same bounded L0 context in every tool", 48, 182, 13, c.muted);

  const hosts = [
    {
      y: 206,
      title: "Pi / Oh My Pi",
      tag: "O(1) cache",
      tagW: 94,
      path: ".pi/extensions/trellis-zero/index.ts",
      d1: "Checks .runtime/state-rev before spawning;",
      d2: "0 subprocess overhead on steady turns.",
    },
    {
      y: 340,
      title: "Codex CLI",
      tag: "SessionStart",
      tagW: 110,
      path: ".codex/hooks.json + .agents/skills/",
      d1: "Invokes trellis-zero hook directly; safe",
      d2: "config.toml merge (zero [features] edits).",
    },
    {
      y: 474,
      title: "Claude Code",
      tag: "Dedup JSON",
      tagW: 98,
      path: ".claude/settings.json + commands/",
      d1: "Preserves user hooks, env & permissions;",
      d2: "hash-deduped SessionStart + compact cues.",
    },
  ];

  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i];
    const hbox = { x: 48, y: h.y, width: 356, height: 118 };
    rect(`Host ${i} card`, hbox.x, hbox.y, hbox.width, hbox.height, c.cardBg, c.border, 1.3, 12);
    // Inset left accent rail so rounded corners stay crisp
    rect(`Host ${i} accent`, 56, h.y + 16, 3.5, 86, c.sky, "none", 0, 1.75);
    text(`Host ${i} title`, h.title, 72, h.y + 32, 17, c.ink, { style: "Bold", box: hbox });
    badge(`Host ${i} tag`, h.tag, 390 - h.tagW, h.y + 15, h.tagW, 22, c.skyBg, c.skyBorder, c.sky, 10.5);
    text(`Host ${i} path`, h.path, 72, h.y + 59, 11.8, c.sky, { font: MONO, box: hbox });
    text(`Host ${i} d1`, h.d1, 72, h.y + 82, 12.5, c.secondary, { box: hbox });
    text(`Host ${i} d2`, h.d2, 72, h.y + 101, 12.5, c.secondary, { box: hbox });
  }

  // Host 4: Standalone CLI / Parallel Agents
  const cliBox = { x: 48, y: 616, width: 356, height: 140 };
  rect("Host CLI card", cliBox.x, cliBox.y, cliBox.width, cliBox.height, c.cardBgAlt, c.emeraldBorder, 1.3, 12);
  text("Host CLI title", "Standalone CLI & Multi-Agent", 66, 646, 16, c.emeraldBright, { style: "Bold", box: cliBox });
  const termBox = { x: 64, y: 659, width: 324, height: 82 };
  rect("Host CLI term", termBox.x, termBox.y, termBox.width, termBox.height, c.wellBg, c.border, 1, 8);
  text("Host CLI cmd1", "$ tro context --json", 76, 681, 11.8, c.emeraldBright, { font: MONO, style: "Bold", box: termBox });
  text("Host CLI cmd2", "$ tro task ready --claim --owner pi-1", 76, 703, 11.8, c.ink, { font: MONO, box: termBox });
  text("Host CLI cmd3", "$ tro task done t-a3f8c1 --evidence ...", 76, 725, 11.8, c.secondary, { font: MONO, box: termBox });

  // =========================================================================
  // LAYER 05: Column 2 — Focal Center: Pure TypeScript Core (x=466..1112, w=646)
  // =========================================================================
  layer("05 - Column 2 Pure TypeScript Core");

  text("Col2 kicker", "02  PURE TYPESCRIPT CORE  (DAG ENGINE + WRITE PIPELINE)", 466, 160, 12.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    tracking: 55,
  });
  text("Col2 sub", "Persist only facts — derive scheduling deterministically, enforce caps at write time", 466, 182, 13, c.muted);

  const coreBox = { x: 466, y: 206, width: 646, height: 550 };
  rect("Core outer card", coreBox.x, coreBox.y, coreBox.width, coreBox.height, c.cardFocalBg, c.emerald, 1.8, 14);

  // Top half: Live Task-Level DAG + Evidence Gate
  text("DAG section title", "Task-Level DAG & Evidence-Gated Unblock", 492, 238, 16.5, c.ink, { style: "Bold", box: coreBox });
  badge("DAG pill", "No LLM Inference", 956, 221, 132, 22, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 10.5);

  const dagWell = { x: 490, y: 254, width: 598, height: 250 };
  rect("DAG well", dagWell.x, dagWell.y, dagWell.width, dagWell.height, c.wellBg, c.border, 1, 10);

  // DAG Edges
  linePath("DAG edge csv->analytics", "M726 316 L830 316", c.emeraldBright, 2.2, { arrow: true });
  linePath("DAG edge csv->report", "M726 334 C778 334 780 416 830 416", c.emerald, 1.8, { arrow: true, opacity: 75 });
  linePath("DAG edge json->report", "M726 436 L830 436", c.rose, 2.2, { arrow: true, dash: [5, 4] });

  text("DAG edge lbl1", "unlocked", 778, 307, 10.5, c.emeraldBright, { font: MONO, style: "Bold", justify: "center", box: dagWell });
  text("DAG edge lbl2", "blocking", 778, 456, 10.5, c.rose, { font: MONO, style: "Bold", justify: "center", box: dagWell });

  // Node 1: t-a3f8c1 CSV Export — DONE
  const nCsv = { x: 510, y: 274, width: 216, height: 86 };
  rect("Node CSV", nCsv.x, nCsv.y, nCsv.width, nCsv.height, c.cardBg, c.emerald, 1.5, 9);
  text("Node CSV id", "t-a3f8c1", 524, 296, 12, c.emeraldBright, { font: MONO, style: "Bold", box: nCsv });
  badge("Node CSV st", "DONE", 650, 281, 64, 20, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 10, c.emeraldBright);
  text("Node CSV title", "CSV Export Pipeline", 524, 321, 14, c.ink, { style: "Bold", box: nCsv });
  text("Node CSV meta", "evidence: tests/csv.test.ts", 524, 344, 10.8, c.secondary, { font: MONO, box: nCsv });

  // Node 2: t-91b20e JSON Export — HOLD
  const nJson = { x: 510, y: 394, width: 216, height: 86 };
  rect("Node JSON", nJson.x, nJson.y, nJson.width, nJson.height, c.cardBg, c.amberBorder, 1.5, 9);
  text("Node JSON id", "t-91b20e", 524, 416, 12, c.amber, { font: MONO, style: "Bold", box: nJson });
  badge("Node JSON st", "HOLD", 650, 401, 64, 20, c.amberBg, c.amberBorder, c.amber, 10, c.amber);
  text("Node JSON title", "JSON Export Schema", 524, 441, 14, c.ink, { style: "Bold", box: nJson });
  text("Node JSON meta", "hold: awaiting sample", 524, 464, 10.8, c.amber, { font: MONO, box: nJson });

  // Node 3: t-44c0d2 CSV Analytics — READY
  const nAna = { x: 834, y: 274, width: 234, height: 86 };
  rect("Node Analytics", nAna.x, nAna.y, nAna.width, nAna.height, c.emeraldBg, c.emeraldBright, 1.8, 9);
  text("Node Analytics id", "t-44c0d2", 848, 296, 12, c.emeraldBright, { font: MONO, style: "Bold", box: nAna });
  badge("Node Analytics st", "READY", 982, 281, 74, 20, c.cardBg, c.emeraldBright, c.emeraldBright, 10, c.emeraldBright);
  text("Node Analytics title", "CSV Analytics Job", 848, 321, 14, c.ink, { style: "Bold", box: nAna });
  text("Node Analytics meta", "auto-ready · claimable", 848, 344, 10.8, c.emeraldBright, { font: MONO, box: nAna });

  // Node 4: t-7e19f0 Full Report — BLOCKED
  const nRep = { x: 834, y: 394, width: 234, height: 86 };
  rect("Node Report", nRep.x, nRep.y, nRep.width, nRep.height, c.cardBg, c.roseBorder, 1.5, 9);
  text("Node Report id", "t-7e19f0", 848, 416, 12, c.rose, { font: MONO, style: "Bold", box: nRep });
  badge("Node Report st", "BLOCKED", 974, 401, 82, 20, c.roseBg, c.roseBorder, c.rose, 10, c.rose);
  text("Node Report title", "Combined Audit Report", 848, 441, 14, c.ink, { style: "Bold", box: nRep });
  text("Node Report meta", "blocked_by: [t-91b20e]", 848, 464, 10.8, c.rose, { font: MONO, box: nRep });

  linePath("Core inner divider", "M490 524 L1088 524", c.divider, 1.1);

  // Bottom half: 5-Stage Concurrency & Validation Write Pipeline
  text("Pipe section title", "Write-Time Concurrency & Context-Cap Pipeline", 492, 554, 16, c.ink, { style: "Bold", box: coreBox });
  text("Pipe section note", "All JSON writes pass here", 1086, 554, 11.8, c.muted, { font: MONO, justify: "right", box: coreBox });

  const stages = [
    { num: "01", title: "Write Lock", sub1: "write.lock", sub2: "O_EXCL + stale", accent: c.sky },
    { num: "02", title: "Hard Caps", sub1: "Unicode cp", sub2: "≤ 4 KiB UTF-8", accent: c.emeraldBright },
    { num: "03", title: "DAG & CAS", sub1: "Cycle check", sub2: "--expected-rev", accent: c.emerald },
    { num: "04", title: "Pre-Hooks", sub1: "Veto pre-I/O", sub2: "Anti-reentry", accent: c.amber },
    { num: "05", title: "Atomic Swap", sub1: "fsync+rename", sub2: "bump state-rev", accent: c.emeraldBright },
  ];

  const sw = 110;
  const sgap = 12;
  const sx0 = 490;
  const sy = 574;
  const sh = 96;

  for (let i = 0; i < stages.length; i++) {
    const st = stages[i];
    const x = sx0 + i * (sw + sgap);
    const sbox = { x, y: sy, width: sw, height: sh };
    rect(`Stage ${i} box`, x, sy, sw, sh, c.wellBg, c.borderStrong, 1.2, 8);
    // Clean inset accent pill inside top of stage card
    rect(`Stage ${i} top`, x + 10, sy + 7, 26, 3, st.accent, "none", 0, 1.5);
    text(`Stage ${i} num`, st.num, x + sw - 10, sy + 21, 10.5, st.accent, {
      font: MONO,
      style: "Bold",
      justify: "right",
      box: sbox,
    });
    text(`Stage ${i} title`, st.title, x + 10, sy + 43, 12.2, c.ink, { style: "Bold", box: sbox });
    text(`Stage ${i} sub1`, st.sub1, x + 10, sy + 64, 10, c.secondary, { font: MONO, box: sbox });
    text(`Stage ${i} sub2`, st.sub2, x + 10, sy + 81, 9.6, c.muted, { font: MONO, box: sbox });
    if (i < stages.length - 1) {
      linePath(
        `Stage arrow ${i}`,
        `M${x + sw + 2} ${sy + sh / 2} L${x + sw + sgap - 2} ${sy + sh / 2}`,
        c.emerald,
        1.7,
        { arrow: true },
      );
    }
  }

  // Context Builder + Lexical Recall strip at bottom of Core (strictly fits inside 598px!)
  const botBar = { x: 490, y: 686, width: 598, height: 52 };
  rect("Core bottom bar", botBar.x, botBar.y, botBar.width, botBar.height, c.emeraldBg, c.emeraldBorder, 1.1, 8);
  text(
    "Core bottom l1",
    "Progressive L0 Context (≤ 3,600 chars) · Local BM25 + CJK + ID Recall",
    506,
    709,
    13,
    c.emeraldBright,
    { style: "Bold", box: botBar },
  );
  text(
    "Core bottom l2",
    "Corrupt isolation · superseded_by lineage · ref drift check · zero truncation",
    506,
    728,
    10.5,
    c.secondary,
    { font: MONO, box: botBar },
  );

  // =========================================================================
  // LAYER 06: Column 3 — .trellis/ Workspace & Thin Bridges (x=1174..1552, w=378)
  // =========================================================================
  layer("06 - Column 3 Storage and Optional Bridges");

  text("Col3 kicker", "03  SINGLE SOURCE OF TRUTH", 1174, 160, 12.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    tracking: 55,
  });
  text("Col3 sub", "Fixed .trellis/ workspace + isolated adapters", 1174, 182, 13, c.muted);

  const storeCard = { x: 1174, y: 206, width: 378, height: 326 };
  rect("Storage card", storeCard.x, storeCard.y, storeCard.width, storeCard.height, c.cardBg, c.border, 1.3, 12);
  text("Storage title", ".trellis/ Workspace", 1194, 236, 17, c.ink, { style: "Bold", box: storeCard });
  badge("Storage badge", "Git-native", 1450, 219, 86, 22, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 10.5);

  const treeWell = { x: 1190, y: 250, width: 346, height: 266 };
  rect("Storage tree well", treeWell.x, treeWell.y, treeWell.width, treeWell.height, c.wellBg, c.border, 1, 8);

  // Vector tree connector lines for tasks/t-a3f8c1-*/ children
  linePath("Tree branch v", "M1214 371 L1214 416", c.borderStrong, 1.2);
  linePath("Tree branch h1", "M1214 388 L1228 388", c.borderStrong, 1.2);
  linePath("Tree branch h2", "M1214 416 L1228 416", c.borderStrong, 1.2);

  const treeRows = [
    { path: "project.json", x: 1204, tag: "CLI · ≤2K", col: c.emeraldBright, y: 276, bold: true },
    { path: "config.json", x: 1204, tag: "embed:false", col: c.sky, y: 304, bold: true },
    { path: "index.md", x: 1204, tag: "L0 catalog", col: c.secondary, y: 332, bold: false },
    { path: "tasks/t-a3f8c1-*/", x: 1204, tag: "hash ID", col: c.ink, y: 364, bold: true },
    { path: "task.json", x: 1234, tag: "CLI · ≤4K", col: c.emeraldBright, y: 392, bold: true },
    { path: "plan.md", x: 1234, tag: "free MD", col: c.secondary, y: 420, bold: false },
    { path: "spec/ · research/", x: 1204, tag: "BM25 docs", col: c.sky, y: 452, bold: false },
    { path: ".runtime/ (ignored)", x: 1204, tag: "locks · rev", col: c.muted, y: 484, bold: false },
  ];

  for (let i = 0; i < treeRows.length; i++) {
    const r = treeRows[i];
    text(`Tree path ${i}`, r.path, r.x, r.y, 12.2, r.col, {
      font: MONO,
      style: r.bold ? "Bold" : "Regular",
      box: treeWell,
    });
    text(`Tree tag ${i}`, r.tag, 1522, r.y, 10.8, c.muted, { font: MONO, justify: "right", box: treeWell });
    if (i < treeRows.length - 1 && i !== 3 && i !== 4) {
      linePath(`Tree sep ${i}`, `M1204 ${r.y + 10} L1522 ${r.y + 10}`, c.divider, 0.7, { opacity: 55 });
    }
  }

  // Card 2: deja-vu External History Bridge
  const dejaCard = { x: 1174, y: 550, width: 378, height: 96 };
  rect("Deja card", dejaCard.x, dejaCard.y, dejaCard.width, dejaCard.height, c.cardBgAlt, c.violetBorder, 1.3, 12, [6, 4]);
  text("Deja title", "deja-vu History Bridge", 1194, 578, 15.5, c.ink, { style: "Bold", box: dejaCard });
  badge("Deja tag", "Optional", 1456, 561, 80, 22, c.violetBg, c.violetBorder, c.violet, 10.5);
  text("Deja cmd", "tro history search  →  deja --no-embed", 1194, 604, 11.2, c.violet, { font: MONO, box: dejaCard });
  text("Deja desc", "No private log parsers in Core; graceful fallback.", 1194, 628, 12, c.secondary, { box: dejaCard });

  // Card 3: Isolated migrate/ layer
  const migCard = { x: 1174, y: 660, width: 378, height: 96 };
  rect("Migrate card", migCard.x, migCard.y, migCard.width, migCard.height, c.cardBgAlt, c.amberBorder, 1.3, 12, [6, 4]);
  text("Migrate title", "Isolated migrate/ Layer", 1194, 688, 15.5, c.ink, { style: "Bold", box: migCard });
  badge("Migrate tag", "--dry-run", 1452, 671, 84, 22, c.amberBg, c.amberBorder, c.amber, 10.5);
  text("Migrate cmd", "Trellis / mini-trellis  →  Core validator", 1194, 714, 11.2, c.amber, { font: MONO, box: migCard });
  text("Migrate desc", "Overflow moved to plan.md & legacy/; 0 Core debt.", 1194, 738, 12, c.secondary, { box: migCard });

  // =========================================================================
  // LAYER 07: Bottom Engineering Spec Strip (y=792..884)
  // =========================================================================
  layer("07 - Footer guarantees strip");

  rect("Footer bar", 48, 792, W - 96, 92, c.footerBg, c.border, 1.2, 12);

  const metrics = [
    {
      kicker: "WRITE-TIME CAPS",
      val: "title≤80 cp · desc≤300 cp · ≤4 KiB",
      sub: "Hard built-in limits; rejects without echoing input",
      accent: c.emeraldBright,
    },
    {
      kicker: "CONCURRENCY SAFETY",
      val: "write.lock · rev CAS · atomic claim",
      sub: "Verified under 8-process parallel CLI contention",
      accent: c.sky,
    },
    {
      kicker: "STARTUP CONTEXT",
      val: "Bounded L0 ≤ 3,600 chars",
      sub: "Exact totals, ready/blocked DAG & corrupt alerts",
      accent: c.emeraldBright,
    },
    {
      kicker: "RUNTIME & ECOSYSTEM",
      val: "Node.js ≥ 20 · Pure ESM TypeScript",
      sub: "Exit codes 0–5 · JSON envelope · MIT License",
      accent: c.amber,
    },
  ];

  const colW = (W - 96) / 4;
  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i];
    const x = 48 + i * colW;
    const mbox = { x, y: 792, width: colW, height: 92 };
    if (i > 0) linePath(`Footer sep ${i}`, `M${x} 810 L${x} 866`, c.divider, 1.1);
    text(`Metric kicker ${i}`, m.kicker, x + 22, 818, 10.5, m.accent, {
      font: MONO,
      style: "Bold",
      tracking: 45,
      box: mbox,
    });
    text(`Metric val ${i}`, m.val, x + 22, 843, 12.8, c.ink, { font: MONO, style: "Bold", box: mbox });
    text(`Metric sub ${i}`, m.sub, x + 22, 866, 12, c.muted, { box: mbox });
  }

  // Export artifacts
  fs.mkdirSync(outDir, { recursive: true });
  const stem = path.join(outDir, `hero-${themeName}`);
  cmd("document.save", { path: `${stem}.vectorcraft`, compress: false });
  cmd("document.export", {
    path: `${stem}.svg`,
    svg: { outlineText: true, objectIds: "unique", decimals: 2 },
  });
  cmd("document.export", {
    path: `${stem}.png`,
    ppi: 144,
    antiAlias: "type",
    background: c.pngBg,
  });
  cmd("document.inspect", { kind: "Type", limit: 250 });

  const run = spawnSync(cli, ["run", "--commands", "-"], {
    input: JSON.stringify(steps),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, VECTORCRAFT_NO_PREFS: "1" },
  });

  if (run.status !== 0) {
    console.error(`[${themeName}] vectorcraft-cli failed (exit ${run.status}):`);
    console.error(run.stderr || run.error?.message);
    process.exit(1);
  }

  const results = (run.stdout || "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const warnings = results.filter((r) => r.warning || r.result?.warning);
  const lastInspect = results.at(-1)?.result ?? results.at(-1);
  const items = lastInspect?.objects ?? lastInspect?.items ?? [];

  const overlaps = [];
  const outOfBounds = [];
  const containerOverflows = [];

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const ba = a.bounds;
    if (!ba) continue;
    if (ba.x < 12 || ba.y < 12 || ba.x + ba.width > W - 12 || ba.y + ba.height > H - 12) {
      outOfBounds.push({ name: a.name, bounds: ba });
    }
    const parentBox = expectedContainers.get(a.name);
    if (parentBox) {
      const pad = 4;
      if (
        ba.x < parentBox.x + pad ||
        ba.y < parentBox.y + 1 ||
        ba.x + ba.width > parentBox.x + parentBox.width - pad ||
        ba.y + ba.height > parentBox.y + parentBox.height - 1
      ) {
        containerOverflows.push({
          name: a.name,
          rightDelta: +(ba.x + ba.width - (parentBox.x + parentBox.width - pad)).toFixed(1),
          leftDelta: +(parentBox.x + pad - ba.x).toFixed(1),
          bottomDelta: +(ba.y + ba.height - (parentBox.y + parentBox.height - 1)).toFixed(1),
        });
      }
    }
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      const bb = b.bounds;
      if (!bb) continue;
      const ox = Math.min(ba.x + ba.width, bb.x + bb.width) - Math.max(ba.x, bb.x);
      const oy = Math.min(ba.y + ba.height, bb.y + bb.height) - Math.max(ba.y, bb.y);
      if (ox > 1 && oy > 1) {
        overlaps.push({ a: a.name, b: b.name, ox: +ox.toFixed(1), oy: +oy.toFixed(1) });
      }
    }
  }

  const sizes = [".vectorcraft", ".svg", ".png"].map((ext) => ({
    file: path.relative(repoRoot, `${stem}${ext}`),
    kb: +(fs.statSync(`${stem}${ext}`).size / 1024).toFixed(1),
  }));

  console.log(
    JSON.stringify(
      {
        theme: themeName,
        steps: steps.length,
        textObjects: items.length,
        warnings: warnings.length,
        outOfBounds,
        containerOverflows,
        overlaps,
        outputs: sizes,
      },
      null,
      2,
    ),
  );

  if (outOfBounds.length > 0 || containerOverflows.length > 0 || overlaps.length > 0) {
    process.exitCode = 1;
  }
}

buildHero("dark");
buildHero("light");
