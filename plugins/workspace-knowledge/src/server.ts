import { definePlugin } from "@apollo/plugin-sdk";
import {
  buildContext,
  configure,
  listSkillsTool,
  loadProfile,
  parseSettings,
  readSkillTool,
  ruleInfos,
  skillInfos,
  type KnowledgeSettings,
} from "./knowledge.js";

let settings: KnowledgeSettings;

definePlugin({
  activate: (ctx) => {
    settings = parseSettings(ctx.settings);
  },
  tools: {
    list_skills: () => listSkillsTool(settings),
    read_skill: (input) => readSkillTool(settings, input),
  },
  rpc: {
    context: async () => buildContext(await loadProfile(settings)),
    skills: async () => ({ skills: skillInfos(await loadProfile(settings)) }),
    rules: async () => ({ rules: ruleInfos(await loadProfile(settings)) }),
    configure: async (params) => {
      settings = configure(settings, params);
      return { ok: true };
    },
  },
});
