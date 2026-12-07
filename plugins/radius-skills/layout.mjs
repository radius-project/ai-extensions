// The skills this plugin ships, and the shared files that each one gets in its
// scripts/ folder. The list is explicit because types.mjs is a command that
// SKILL.md runs, not a module that another script imports, so following import
// statements would leave it out.
export const SKILLS = {
  "radius-app-model": [
    "common.mjs",
    "radius-rules.mjs",
    "bicep.mjs",
    "radius-types.mjs",
    "types.mjs"
  ],
  "radius-app-plan": ["common.mjs", "radius-rules.mjs", "bicep.mjs"],
  "radius-app-deploy": [
    "common.mjs",
    "radius-rules.mjs",
    "bicep.mjs",
    "radius-types.mjs",
    "types.mjs"
  ]
};

// Shared files that live outside shared/, by name. radius-rules.mjs holds the
// Radius rules that Radius Canvas also runs, so it lives in
// @radius-project/core, and the skills get a copy of the same file.
export const SHARED_ELSEWHERE = {
  "radius-rules.mjs": "../../packages/core/src/modeling/radius-rules.mjs"
};
