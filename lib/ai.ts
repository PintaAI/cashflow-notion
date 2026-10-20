import { openai } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";

export const aiModel = wrapLanguageModel({
  model: openai(process.env.OPENAI_MODEL || "gpt-5.4-mini"),
  middleware: defaultSettingsMiddleware({
    settings: {
      providerOptions: { openai: { reasoningEffort: "low" } },
    },
  }),
});
