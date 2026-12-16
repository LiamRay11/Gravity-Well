// Model catalog exposed to T3: Neon, Carbon, Hydrogen (all direct Task Mode),
// plus Hypervisor (Hydrogen orchestrates, Neon executes). Goal behaviour is
// the /goal profile, not a separate model variant.

const MODELS = [
  {
    id: "gemini-neon",
    modelId: "gemini-neon",
    name: "Gemini Neon",
    description: "Deeper analysis. Balanced default for Task Mode.",
    modeId: "797f3d0293f288ad",
    modeEnum: 3,
    profile: "standard",
  },
  {
    id: "gemini-carbon",
    modelId: "gemini-carbon",
    name: "Gemini Carbon",
    description: "Code & complex work. Strongest option for heavy coding and long multi-step tasks.",
    modeId: "95a4c0abcba24364",
    modeEnum: 8,
    profile: "standard",
  },
  {
    id: "gemini-hydrogen",
    modelId: "gemini-hydrogen",
    name: "Gemini Hydrogen",
    description: "Everyday help. Fastest option for short, simple tasks.",
    modeId: "56fdd199312815e2",
    modeEnum: 1,
    profile: "standard",
  },
  {
    id: "hypervisor",
    modelId: "hypervisor",
    name: "Hypervisor (Neon)",
    description: "Neon orchestrates custom Neon subagents (single or parallel), reviews results, and loops persistently until done.",
    modeId: "797f3d0293f288ad",
    modeEnum: 3,
    profile: "standard",
    orchestrator: true,
  },
];

// Stored selections from earlier provider versions collapse onto the three.
const ALIASES = {
  neon: "gemini-neon",
  carbon: "gemini-carbon",
  hydrogen: "gemini-hydrogen",
  opus: "hypervisor",
  "opus-5-5": "hypervisor",
  orchestrator: "hypervisor",
  auto: "gemini-neon",
  "gemini-auto": "gemini-neon",
  "gemini-task-mode": "gemini-neon",
  "gemini-task-mode-goal": "gemini-neon",
  "gemini-task-mode-fast": "gemini-hydrogen",
  goal: "gemini-neon",
  fast: "gemini-hydrogen",
  "claude-opus": "hypervisor",
};

const DEFAULT_MODEL_ID = "gemini-neon";
const DEFAULT_MODE_ID = MODELS[0].modeId;

function canonical(modelId) {
  const id = String(modelId || "").trim();
  if (!id) return DEFAULT_MODEL_ID;
  if (ALIASES[id]) return ALIASES[id];
  return MODELS.some((m) => m.id === id) ? id : DEFAULT_MODEL_ID;
}

function byId(modelId) {
  return MODELS.find((m) => m.id === canonical(modelId)) || MODELS[0];
}

function modeIdFor(modelId) {
  return byId(modelId).modeId;
}

function modeEnumFor(modelId) {
  return byId(modelId).modeEnum;
}

function modeEnumForModeId(modeId) {
  const m = MODELS.find((x) => x.modeId === modeId);
  return m ? m.modeEnum : MODELS[0].modeEnum;
}

function profileFor(modelId) {
  const raw = String(modelId || "").trim();
  if (raw === "gemini-task-mode-goal" || raw === "goal") return "goal-verified";
  return byId(raw).profile;
}

function isOrchestrator(modelId) {
  return Boolean(byId(modelId).orchestrator);
}

function availableModels() {
  return MODELS.map(({ modelId, name, description }) => ({ modelId, name, description }));
}

module.exports = {
  MODELS,
  ALIASES,
  DEFAULT_MODEL_ID,
  DEFAULT_MODE_ID,
  canonical,
  byId,
  modeIdFor,
  modeEnumFor,
  modeEnumForModeId,
  profileFor,
  isOrchestrator,
  availableModels,
};
