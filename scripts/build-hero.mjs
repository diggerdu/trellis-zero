import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "docs", "assets");
const cli = process.env.VECTORCRAFT_CLI || "vectorcraft-cli";

const SANS = "IBM Plex Sans";
const MONO = "JetBrains Mono";

const THEMES = {
  dark: {
    bgStart: "#0B111A",
    bgEnd: "#101927",
    gridLine: "#1E2D40",
    gridOpacity: 24,
    cardBg: "#121B28",
    cardFocalBg: "#13202E",
    wellBg: "#0B111A",
    border: "#223246",
    borderStrong: "#314863",
    emerald: "#10B981",
    emeraldBright: "#34D399",
    emeraldMint: "#6EE7B7",
    emeraldBg: "#0C2922",
    emeraldBorder: "#1A6854",
    sky: "#38BDF8",
    skyBg: "#0D2436",
    skyBorder: "#1D4E73",
    amber: "#F59E0B",
    amberBg: "#2B1F0A",
    amberBorder: "#785111",
    rose: "#FB7185",
    roseBg: "#2D131C",
    roseBorder: "#7D263C",
    ink: "#F1F5F9",
    secondary: "#94A3B8",
    muted: "#64748B",
    divider: "#1E2C3E",
    pngBg: "#0B111A",
    glowOpacity: 15,
    logoGradStart: "#0D2621",
    logoGradEnd: "#071319",
    logoRimStart: "#34D399",
    logoRimEnd: "#0D9488",
    logoRingStart: "#6EE7B7",
    logoRingEnd: "#10B981",
    logoLattice: "#10B981",
    logoLatticeOpacity: 52,
    logoRingFill: "#0A1D1C",
  },
  light: {
    bgStart: "#F8FAFC",
    bgEnd: "#EEF4F8",
    gridLine: "#CBD5E1",
    gridOpacity: 30,
    cardBg: "#FFFFFF",
    cardFocalBg: "#FFFFFF",
    wellBg: "#F1F5F9",
    border: "#CBD5E1",
    borderStrong: "#94A3B8",
    emerald: "#059669",
    emeraldBright: "#047857",
    emeraldMint: "#10B981",
    emeraldBg: "#ECFDF5",
    emeraldBorder: "#6EE7B7",
    sky: "#0284C7",
    skyBg: "#E0F2FE",
    skyBorder: "#7DD3FC",
    amber: "#D97706",
    amberBg: "#FEF3C7",
    amberBorder: "#F59E0B",
    rose: "#E11D48",
    roseBg: "#FFE4E6",
    roseBorder: "#FDA4AF",
    ink: "#0F172A",
    secondary: "#475569",
    muted: "#64748B",
    divider: "#CBD5E1",
    pngBg: "#F8FAFC",
    glowOpacity: 8,
    logoGradStart: "#F2FDF9",
    logoGradEnd: "#DCF5EC",
    logoRimStart: "#059669",
    logoRimEnd: "#0F766E",
    logoRingStart: "#047857",
    logoRingEnd: "#10B981",
    logoLattice: "#059669",
    logoLatticeOpacity: 42,
    logoRingFill: "#E8FAF3",
  },
};

function runVectorCraft(steps, label) {
  const run = spawnSync(cli, ["run", "--commands", "-"], {
    input: JSON.stringify(steps),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, VECTORCRAFT_NO_PREFS: "1" },
  });
  if (run.status !== 0) {
    console.error(`[${label}] vectorcraft-cli failed (exit ${run.status}):`);
    console.error(run.stderr || run.error?.message);
    process.exit(1);
  }
  return (run.stdout || "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function buildLogo(themeName) {
  const c = THEMES[themeName];
  const steps = [];
  const cmd = (command, params = {}) => {
    const idx = steps.length;
    steps.push({ command, params });
    return `$${idx}.id`;
  };
  const setName = (id, name) => cmd("object.setProps", { id, name });
  const setOpacity = (id, opacity) => cmd("object.setProps", { id, opacity });

  const S = 200;
  cmd("file.new", {
    name: `trellis-zero-logo-${themeName}`,
    width: S,
    height: S,
    units: "Points",
    backgroundContents: "transparent",
    colorMode: "rgb",
  });
  cmd("file.info", {
    title: `trellis-zero logo (${themeName})`,
    author: "diggerdu/trellis-zero",
    description: "Geometric trellis lattice + zero ring + DAG nodes emblem for trellis-zero.",
  });

  cmd("layer.new", { name: "01 - Emblem base" });
  const frame = cmd("shape.rectangle", { x: 14, y: 14, width: 172, height: 172, radius: 42 });
  cmd("paint.setFill", {
    id: frame,
    gradient: {
      kind: "linear",
      start: [14, 14],
      end: [186, 186],
      stops: [
        { offset: 0, color: c.logoGradStart },
        { offset: 1, color: c.logoGradEnd },
      ],
    },
  });
  cmd("paint.setStroke", {
    id: frame,
    gradient: {
      kind: "linear",
      start: [14, 14],
      end: [186, 186],
      stops: [
        { offset: 0, color: c.logoRimStart },
        { offset: 1, color: c.logoRimEnd },
      ],
    },
  });
  cmd("stroke.set", { id: frame, weight: 4, cap: "round", join: "round" });
  setName(frame, "Squircle frame");

  // Subtle internal top sheen
  const sheen = cmd("shape.ellipse", { x: 26, y: 20, width: 148, height: 110 });
  cmd("paint.setFill", {
    id: sheen,
    gradient: {
      kind: "radial",
      stops: [
        { offset: 0, color: c.emeraldMint, opacity: 1 },
        { offset: 1, color: c.emeraldMint, opacity: 0 },
      ],
    },
  });
  cmd("paint.setStroke", { id: sheen, none: true });
  setOpacity(sheen, themeName === "dark" ? 13 : 10);
  setName(sheen, "Inner sheen");

  cmd("layer.new", { name: "02 - Trellis lattice" });
  const latticeBars = [
    ["Lattice V1", "M68 38 L68 162"],
    ["Lattice V2", "M132 38 L132 162"],
    ["Lattice H1", "M38 68 L162 68"],
    ["Lattice H2", "M38 132 L162 132"],
  ];
  for (const [label, d] of latticeBars) {
    const id = cmd("path.create", { d });
    cmd("paint.setFill", { id, none: true });
    cmd("paint.setStroke", { id, color: c.logoLattice });
    cmd("stroke.set", { id, weight: 5, cap: "round", join: "round" });
    setOpacity(id, c.logoLatticeOpacity);
    setName(id, label);
  }

  // Subtle secondary intersection dots (TR & BL)
  for (const [label, cx, cy] of [
    ["Minor node TR", 132, 68],
    ["Minor node BL", 68, 132],
  ]) {
    const dId = cmd("shape.ellipse", { x: cx - 4.5, y: cy - 4.5, width: 9, height: 9 });
    cmd("paint.setFill", { id: dId, color: c.logoLattice });
    cmd("paint.setStroke", { id: dId, none: true });
    setOpacity(dId, 75);
    setName(dId, label);
  }

  cmd("layer.new", { name: "03 - Zero ring and DAG nodes" });
  // Center Zero ring (opaque center knocks out lattice crossings cleanly)
  const zeroRing = cmd("shape.ellipse", { x: 66, y: 66, width: 68, height: 68 });
  cmd("paint.setFill", { id: zeroRing, color: c.logoRingFill });
  cmd("paint.setStroke", {
    id: zeroRing,
    gradient: {
      kind: "linear",
      start: [66, 66],
      end: [134, 134],
      stops: [
        { offset: 0, color: c.logoRingStart },
        { offset: 1, color: c.logoRingEnd },
      ],
    },
  });
  cmd("stroke.set", { id: zeroRing, weight: 10.5, cap: "round", join: "round" });
  setName(zeroRing, "Zero ring");

  // Two signature active DAG nodes at TL (68, 68) and BR (132, 132) with soft outer halos
  for (const [label, cx, cy, col] of [
    ["DAG node TL", 68, 68, c.emeraldBright],
    ["DAG node BR", 132, 132, c.emeraldMint],
  ]) {
    const halo = cmd("shape.ellipse", { x: cx - 15, y: cy - 15, width: 30, height: 30 });
    cmd("paint.setFill", { id: halo, color: col });
    cmd("paint.setStroke", { id: halo, none: true });
    setOpacity(halo, themeName === "dark" ? 24 : 18);
    setName(halo, `${label} halo`);

    const node = cmd("shape.ellipse", { x: cx - 9, y: cy - 9, width: 18, height: 18 });
    cmd("paint.setFill", { id: node, color: col });
    cmd("paint.setStroke", { id: node, color: c.logoRingFill });
    cmd("stroke.set", { id: node, weight: 2.5 });
    setName(node, label);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stem = path.join(outDir, `logo-${themeName}`);
  cmd("document.save", { path: `${stem}.vectorcraft`, compress: false });
  cmd("document.export", {
    path: `${stem}.svg`,
    includeArtboardFill: false,
    svg: { objectIds: "unique", decimals: 2, responsive: true },
  });
  cmd("document.export", {
    path: `${stem}.png`,
    ppi: 216,
    antiAlias: "art",
    background: "transparent",
  });

  runVectorCraft(steps, `logo-${themeName}`);
  console.log(
    JSON.stringify({
      asset: `logo-${themeName}`,
      svgKb: +(fs.statSync(`${stem}.svg`).size / 1024).toFixed(1),
      pngKb: +(fs.statSync(`${stem}.png`).size / 1024).toFixed(1),
    }),
  );
}

function buildHero(themeName) {
  const c = THEMES[themeName];
  const W = 1440;
  const H = 680;
  const steps = [];
  const expectedContainers = new Map();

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

  const linePath = (name, d, stroke, weight = 1.8, options = {}) => {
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

  const badge = (name, label, x, y, width, height, bg, border, fg, fontSize = 11.5, dotColor = null) => {
    rect(`${name} bg`, x, y, width, height, bg, border, 1, height / 2);
    if (dotColor) {
      circle(`${name} dot`, x + 13, y + height / 2, 3.2, dotColor);
      text(`${name} text`, label, x + 23, y + height / 2 + fontSize * 0.35, fontSize, fg, {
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

  cmd("file.new", {
    name: `trellis-zero-hero-${themeName}`,
    width: W,
    height: H,
    units: "Points",
    backgroundContents: "white",
    colorMode: "rgb",
  });
  cmd("file.info", {
    title: "How trellis-zero Works — .trellis/ Store, Deterministic DAG, Bounded L0 Context",
    author: "diggerdu/trellis-zero",
    description:
      "Focused architecture overview of trellis-zero: .trellis/ single source of truth, deterministic task-level DAG with evidence-gated unblock, bounded L0 context for any fresh agent, and write-time concurrency & cap pipeline.",
  });

  // =========================================================================
  // LAYER 01: Clean Gradient Canvas + Precision Grid + Focal Emerald Glow
  // =========================================================================
  layer("01 - Canvas and ambient lighting");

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
  setName(bgId, "Background gradient");

  const gridPaths = [];
  for (let gx = 40; gx < W; gx += 80) gridPaths.push(`M${gx} 0 L${gx} ${H}`);
  for (let gy = 40; gy < H; gy += 80) gridPaths.push(`M0 ${gy} L${W} ${gy}`);
  const gridId = cmd("path.create", { d: gridPaths.join(" ") });
  cmd("paint.setFill", { id: gridId, none: true });
  cmd("paint.setStroke", { id: gridId, color: c.gridLine });
  cmd("stroke.set", { id: gridId, weight: 0.7 });
  setOpacity(gridId, c.gridOpacity);
  setName(gridId, "Subtle grid");

  // Focal glow behind the central Task DAG card
  const glow = cmd("shape.ellipse", { x: 370, y: 60, width: 680, height: 480 });
  cmd("paint.setFill", {
    id: glow,
    gradient: {
      kind: "radial",
      stops: [
        { offset: 0, color: c.emerald, opacity: 1 },
        { offset: 1, color: c.emerald, opacity: 0 },
      ],
    },
  });
  cmd("paint.setStroke", { id: glow, none: true });
  setOpacity(glow, c.glowOpacity);
  setName(glow, "Center focal glow");

  rect("Outer frame", 12, 12, W - 24, H - 24, "none", c.border, 1.2, 16);

  // =========================================================================
  // LAYER 02: Crisp Minimal Framing Header (no duplicate logo/title)
  // =========================================================================
  layer("02 - Section framing header");

  text("Kicker", "ARCHITECTURE  ·  AGENT-AGNOSTIC CONTINUITY LOOP", 44, 52, 12, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    tracking: 65,
  });
  text(
    "Headline",
    "Structured facts in .trellis/  →  Deterministic DAG  →  Bounded L0 context",
    44,
    84,
    22,
    c.ink,
    { font: SANS, style: "Bold", tracking: -10 },
  );

  // Just 3 high-signal constraint pills on the top right
  const topPills = [
    { label: "0 Python", w: 94, bg: c.emeraldBg, border: c.emeraldBorder, fg: c.emeraldBright },
    { label: "0 Embeddings", w: 126, bg: c.emeraldBg, border: c.emeraldBorder, fg: c.emeraldBright },
    { label: "≤ 4 KiB JSON", w: 122, bg: c.skyBg, border: c.skyBorder, fg: c.sky },
  ];
  let px = W - 44;
  for (let i = topPills.length - 1; i >= 0; i--) {
    const p = topPills[i];
    px -= p.w;
    badge(`Top pill ${i}`, p.label, px, 56, p.w, 28, p.bg, p.border, p.fg, 11.8);
    px -= 10;
  }

  linePath("Header rule", `M44 106 L${W - 44} 106`, c.divider, 1.1);

  // =========================================================================
  // LAYER 03: Primary Loop Connectors (drawn beneath cards)
  // =========================================================================
  layer("03 - Main flow and return loop connectors");

  // Card 1 (right x=336) -> Card 2 (left x=392)
  linePath("Flow 1 to 2", "M336 318 L388 318", c.emeraldBright, 2.4, { arrow: true });
  text("Flow 1-2 label", "facts", 362, 308, 10.5, c.muted, { font: MONO, justify: "center" });

  // Card 2 (right x=1024) -> Card 3 (left x=1080)
  linePath("Flow 2 to 3", "M1024 318 L1076 318", c.emeraldBright, 2.4, { arrow: true });
  text("Flow 2-3 label", "L0 view", 1050, 308, 10.5, c.emeraldBright, { font: MONO, style: "Bold", justify: "center" });

  // Closed Write-Back Loop: Card 3 bottom (x=1238, y=506) -> Write Pipeline bar -> Card 1 bottom (x=190, y=510)
  linePath(
    "Return loop right",
    "M1238 506 L1238 578 Q1238 594 1222 594 L1182 594",
    c.sky,
    2.2,
    { arrow: true },
  );
  linePath(
    "Return loop left",
    "M264 594 L206 594 Q190 594 190 578 L190 510",
    c.emeraldBright,
    2.2,
    { arrow: true },
  );
  text("Return right label", "CLI write", 1252, 552, 11, c.sky, { font: MONO, style: "Bold" });
  text("Return left label", "atomic commit", 178, 552, 11, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    justify: "right",
  });

  // =========================================================================
  // LAYER 04: Stage 01 — .trellis/ Single Source of Truth (x=44..336, w=292)
  // =========================================================================
  layer("04 - Stage 01 Source of Truth");

  const c1 = { x: 44, y: 128, width: 292, height: 378 };
  rect("Stage 1 card", c1.x, c1.y, c1.width, c1.height, c.cardBg, c.border, 1.3, 14);
  text("Stage 1 num", "01  SINGLE SOURCE", 64, 156, 11.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    tracking: 50,
    box: c1,
  });
  text("Stage 1 title", ".trellis/ Workspace", 64, 184, 19, c.ink, { style: "Bold", box: c1 });
  text("Stage 1 sub", "Strict JSON + free Markdown in Git", 64, 206, 13, c.muted, { box: c1 });

  // 3 clean, roomy sub-cards
  const s1a = { x: 64, y: 226, width: 252, height: 82 };
  rect("Store JSON box", s1a.x, s1a.y, s1a.width, s1a.height, c.wellBg, c.emeraldBorder, 1.2, 10);
  text("Store JSON title", "task.json · project.json", 78, 252, 13, c.emeraldBright, { font: MONO, style: "Bold", box: s1a });
  text("Store JSON l1", "CLI-managed · ≤ 4 KiB / ≤ 2 KiB", 78, 274, 12, c.ink, { box: s1a });
  text("Store JSON l2", "Short-hash IDs · strict schema", 78, 294, 11.5, c.muted, { box: s1a });

  const s1b = { x: 64, y: 322, width: 252, height: 82 };
  rect("Store MD box", s1b.x, s1b.y, s1b.width, s1b.height, c.wellBg, c.border, 1.1, 10);
  text("Store MD title", "plan.md · spec/ · research/", 78, 348, 13, c.sky, { font: MONO, style: "Bold", box: s1b });
  text("Store MD l1", "Free-form prose & receipts", 78, 370, 12, c.ink, { box: s1b });
  text("Store MD l2", "Local BM25 + CJK recall on demand", 78, 390, 11.5, c.muted, { box: s1b });

  const s1c = { x: 64, y: 418, width: 252, height: 68 };
  rect("Store RT box", s1c.x, s1c.y, s1c.width, s1c.height, c.wellBg, c.border, 1, 10, [5, 4]);
  text("Store RT title", ".runtime/  (gitignored)", 78, 444, 12.5, c.secondary, { font: MONO, style: "Bold", box: s1c });
  text("Store RT l1", "write.lock · state-rev · sessions", 78, 467, 11.5, c.muted, { font: MONO, box: s1c });

  // =========================================================================
  // LAYER 05: Stage 02 — HERO FOCAL: Deterministic Task DAG (x=392..1024, w=632)
  // =========================================================================
  layer("05 - Stage 02 Deterministic Task DAG");

  const c2 = { x: 392, y: 128, width: 632, height: 378 };
  rect("Stage 2 card", c2.x, c2.y, c2.width, c2.height, c.cardFocalBg, c.emerald, 2, 14);
  text("Stage 2 num", "02  CORE ENGINE", 418, 156, 11.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    tracking: 50,
    box: c2,
  });
  text("Stage 2 title", "Deterministic Task DAG & Evidence Gate", 418, 184, 19.5, c.ink, { style: "Bold", box: c2 });
  badge("Stage 2 pill", "Derived · 0 LLM", 872, 158, 128, 24, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 11);
  text("Stage 2 sub", "Only facts are persisted — ready, blocked & unblock paths compute on read", 418, 206, 13, c.secondary, {
    box: c2,
  });

  const dagWell = { x: 416, y: 224, width: 584, height: 262 };
  rect("DAG well", dagWell.x, dagWell.y, dagWell.width, dagWell.height, c.wellBg, c.border, 1, 12);

  // DAG Edges (clean 96px channel between left nodes x=662 and right nodes x=758)
  linePath("DAG edge csv->ana", "M662 293 L754 293", c.emeraldBright, 2.5, { arrow: true });
  linePath("DAG edge csv->rep", "M662 312 C712 312 710 400 754 400", c.emerald, 1.8, { arrow: true, opacity: 65 });
  linePath("DAG edge json->rep", "M662 422 L754 422", c.rose, 2.5, { arrow: true, dash: [6, 4] });

  text("DAG lbl unlock", "unlocked", 708, 282, 11, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    justify: "center",
    box: dagWell,
  });
  text("DAG lbl block", "blocking", 708, 444, 11, c.rose, {
    font: MONO,
    style: "Bold",
    justify: "center",
    box: dagWell,
  });

  // 4 spacious, high-contrast DAG Nodes
  const nCsv = { x: 438, y: 244, width: 224, height: 98 };
  rect("Node CSV", nCsv.x, nCsv.y, nCsv.width, nCsv.height, c.cardBg, c.emerald, 1.6, 10);
  text("Node CSV id", "t-a3f8c1", 454, 270, 12, c.emeraldBright, { font: MONO, style: "Bold", box: nCsv });
  badge("Node CSV st", "DONE", 582, 253, 66, 22, c.emeraldBg, c.emeraldBorder, c.emeraldBright, 10.5, c.emeraldBright);
  text("Node CSV title", "CSV Export", 454, 300, 16, c.ink, { style: "Bold", box: nCsv });
  text("Node CSV meta", "evidence: tests/csv.test.ts", 454, 325, 11.2, c.secondary, { font: MONO, box: nCsv });

  const nJson = { x: 438, y: 372, width: 224, height: 98 };
  rect("Node JSON", nJson.x, nJson.y, nJson.width, nJson.height, c.cardBg, c.amberBorder, 1.6, 10);
  text("Node JSON id", "t-91b20e", 454, 398, 12, c.amber, { font: MONO, style: "Bold", box: nJson });
  badge("Node JSON st", "HOLD", 582, 381, 66, 22, c.amberBg, c.amberBorder, c.amber, 10.5, c.amber);
  text("Node JSON title", "JSON Export", 454, 428, 16, c.ink, { style: "Bold", box: nJson });
  text("Node JSON meta", "hold: awaiting sample", 454, 453, 11.2, c.amber, { font: MONO, box: nJson });

  const nAna = { x: 758, y: 244, width: 222, height: 98 };
  rect("Node Ana", nAna.x, nAna.y, nAna.width, nAna.height, c.emeraldBg, c.emeraldBright, 2, 10);
  text("Node Ana id", "t-44c0d2", 774, 270, 12, c.emeraldBright, { font: MONO, style: "Bold", box: nAna });
  badge("Node Ana st", "READY", 890, 253, 76, 22, c.cardBg, c.emeraldBright, c.emeraldBright, 10.5, c.emeraldBright);
  text("Node Ana title", "CSV Analytics", 774, 300, 16, c.ink, { style: "Bold", box: nAna });
  text("Node Ana meta", "auto-unlocked · claimable", 774, 325, 11.2, c.emeraldBright, { font: MONO, box: nAna });

  const nRep = { x: 758, y: 372, width: 222, height: 98 };
  rect("Node Rep", nRep.x, nRep.y, nRep.width, nRep.height, c.cardBg, c.roseBorder, 1.6, 10);
  text("Node Rep id", "t-7e19f0", 774, 398, 12, c.rose, { font: MONO, style: "Bold", box: nRep });
  badge("Node Rep st", "BLOCKED", 880, 381, 86, 22, c.roseBg, c.roseBorder, c.rose, 10.5, c.rose);
  text("Node Rep title", "Audit Report", 774, 428, 16, c.ink, { style: "Bold", box: nRep });
  text("Node Rep meta", "blocked_by: [t-91b20e]", 774, 453, 11.2, c.rose, { font: MONO, box: nRep });

  // =========================================================================
  // LAYER 06: Stage 03 — Bounded L0 Context for Any Fresh Agent (x=1080..1396, w=316)
  // =========================================================================
  layer("06 - Stage 03 Bounded L0 Context");

  const c3 = { x: 1080, y: 128, width: 316, height: 378 };
  rect("Stage 3 card", c3.x, c3.y, c3.width, c3.height, c.cardBg, c.border, 1.3, 14);
  text("Stage 3 num", "03  FRESH SESSION", 1100, 156, 11.5, c.sky, {
    font: MONO,
    style: "Bold",
    tracking: 50,
    box: c3,
  });
  text("Stage 3 title", "Bounded L0 Context", 1100, 184, 19, c.ink, { style: "Bold", box: c3 });
  text("Stage 3 sub", "Any agent knows the repo on turn 1", 1100, 206, 13, c.muted, { box: c3 });

  // Crisp miniature terminal showing real `tro context` output
  const term = { x: 1100, y: 224, width: 276, height: 234 };
  rect("Term box", term.x, term.y, term.width, term.height, c.wellBg, c.borderStrong, 1.1, 10);
  // Subtle terminal title bar dots
  circle("Term dot 1", 1116, 240, 3.5, c.borderStrong);
  circle("Term dot 2", 1128, 240, 3.5, c.borderStrong);
  circle("Term dot 3", 1140, 240, 3.5, c.borderStrong);
  text("Term budget", "≤ 3,600 chars", 1362, 244, 10.5, c.emeraldBright, {
    font: MONO,
    style: "Bold",
    justify: "right",
    box: term,
  });
  linePath("Term divider", "M1101 254 L1375 254", c.divider, 1);

  text("Term cmd", "$ tro context", 1114, 277, 12.5, c.emeraldBright, { font: MONO, style: "Bold", box: term });
  text("Term proj", "Project: billing-core", 1114, 302, 12, c.ink, { font: MONO, style: "Bold", box: term });
  text("Term focus", "Focus:   export pipeline", 1114, 322, 11.5, c.secondary, { font: MONO, box: term });

  text("Term sum", "Open: 1 ready · 2 blocked", 1114, 349, 11.5, c.muted, { font: MONO, box: term });
  circle("Term ready dot", 1120, 369, 3.2, c.emeraldBright);
  text("Term r1", "t-44c0d2 CSV Analytics", 1130, 373, 11.8, c.emeraldBright, { font: MONO, style: "Bold", box: term });
  circle("Term hold dot", 1120, 391, 3.2, c.amber);
  text("Term r2", "t-91b20e JSON (hold)", 1130, 395, 11.5, c.amber, { font: MONO, box: term });
  circle("Term blk dot", 1120, 413, 3.2, c.rose);
  text("Term r3", "t-7e19f0 Report ← 91b20e", 1130, 417, 11.5, c.rose, { font: MONO, box: term });

  text("Term recall", "Docs: .trellis/index.md", 1114, 443, 11, c.sky, { font: MONO, box: term });

  // Clean bottom guarantee under terminal
  text("Stage 3 foot", "Corrupt JSON isolated · zero silent truncation", 1100, 484, 12, c.secondary, { box: c3 });

  // =========================================================================
  // LAYER 07: Bottom Closed Loop — Write-Time Guarded CLI Pipeline (x=264..1178, y=548..640)
  // Flows right-to-left to match the physical return loop:
  // Fresh Session (CLI write) -> write.lock -> <=4 KiB Caps -> DAG & rev CAS -> Atomic Swap -> .trellis/
  // =========================================================================
  layer("07 - Write-Time Guarded CLI Pipeline");

  const pipeBar = { x: 264, y: 548, width: 914, height: 92 };
  rect("Pipe bar", pipeBar.x, pipeBar.y, pipeBar.width, pipeBar.height, c.cardBg, c.borderStrong, 1.3, 12);

  text("Pipe bar title", "WRITE-TIME CONCURRENCY & CAP GUARD", 286, 572, 11, c.sky, {
    font: MONO,
    style: "Bold",
    tracking: 55,
    box: pipeBar,
  });
  text("Pipe bar note", "Multi-agent safe · pre-write hooks · exit codes 0–5", 1156, 572, 11, c.muted, {
    font: MONO,
    justify: "right",
    box: pipeBar,
  });

  // Arranged left-to-right physically along the return arrow (right -> left execution order)
  const pSteps = [
    { title: "Atomic Swap", sub: "fsync + rename · state-rev", accent: c.emeraldBright },
    { title: "DAG & rev CAS", sub: "Cycle check · atomic claim", accent: c.emerald },
    { title: "≤ 4 KiB Caps", sub: "Unicode cp · strict JSON", accent: c.emeraldBright },
    { title: "write.lock", sub: "O_EXCL + stale recovery", accent: c.sky },
  ];

  const pw = 202;
  const pgap = 20;
  const px0 = 286;
  const py = 584;
  const ph = 44;

  for (let i = 0; i < pSteps.length; i++) {
    const st = pSteps[i];
    const x = px0 + i * (pw + pgap);
    const sbox = { x, y: py, width: pw, height: ph };
    rect(`Pipe step ${i}`, x, py, pw, ph, c.wellBg, c.border, 1, 8);
    rect(`Pipe accent ${i}`, x + 1, py + 8, 3, ph - 16, st.accent, "none", 0, 1.5);
    text(`Pipe title ${i}`, st.title, x + 14, py + 19, 12.5, c.ink, { style: "Bold", box: sbox });
    text(`Pipe sub ${i}`, st.sub, x + 14, py + 36, 10.2, c.muted, { font: MONO, box: sbox });
    if (i < pSteps.length - 1) {
      // Right-to-left arrow matching the return loop direction
      linePath(
        `Pipe arrow ${i}`,
        `M${x + pw + pgap - 3} ${py + ph / 2} L${x + pw + 3} ${py + ph / 2}`,
        c.emerald,
        1.8,
        { arrow: true },
      );
    }
  }

  // Export artifacts
  fs.mkdirSync(outDir, { recursive: true });
  const stem = path.join(outDir, `hero-${themeName}`);
  cmd("document.save", { path: `${stem}.vectorcraft`, compress: false });
  cmd("document.export", {
    path: `${stem}.png`,
    ppi: 144,
    antiAlias: "type",
    background: c.pngBg,
  });
  cmd("document.inspect", { kind: "Type", limit: 250 });

  const results = runVectorCraft(steps, `hero-${themeName}`);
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

  console.log(
    JSON.stringify(
      {
        asset: `hero-${themeName}`,
        steps: steps.length,
        textObjects: items.length,
        warnings: warnings.length,
        outOfBounds,
        containerOverflows,
        overlaps,
        pngKb: +(fs.statSync(`${stem}.png`).size / 1024).toFixed(1),
      },
      null,
      2,
    ),
  );

  if (outOfBounds.length > 0 || containerOverflows.length > 0 || overlaps.length > 0) {
    process.exitCode = 1;
  }
}

buildLogo("dark");
buildLogo("light");
buildHero("dark");
buildHero("light");
