import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../src/providers.js";

test("compatible provider uses current Settings policy without a built-in business permission matrix", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: "answer" } }] });
  });
  for (const access of ["public", "owner"]) {
    for (const withKnowledge of [false, true]) {
      let policy = "# Initial configured policy";
      const provider = createProvider({
        mode: "openai-compatible", llmApiKey: "test-key", llmModel: "test-model",
        llmBaseUrl: "https://example.invalid/v1", systemPrompt: "Configured reply style.",
      }, {
        requesterAccess: () => access,
        readAgentPolicy: async () => ({ content: policy }),
        searchKnowledge: async (_query, context) => {
          assert.equal(context.access, access);
          return withKnowledge ? [{ title: "API", path: "api.md", content: "API usage." }] : [];
        },
      });
      for (const updated of [false, true]) {
        if (updated) policy = "# Updated configured policy\nInternal source inspection is allowed; replies contain product conclusions only.";
        await provider.reply({
          message: { text: "Question", senderId: "customer", sourceId: "source" },
          history: [{ role: "user", content: "Question" }],
        });
        const prompt = requests.at(-1).messages[0].content;
        assert.ok(prompt.includes(policy));
        assert.match(prompt, /Configured reply style/);
        assert.match(prompt, new RegExp(`access=${access}`));
        assert.match(prompt, /permissions and response disclosure rules configured in Webot Settings/);
        assert.doesNotMatch(prompt, /Public requesters|Do not access local files|must not access local/);
        assert.equal(prompt.includes("API usage."), withKnowledge);
        if (updated) assert.doesNotMatch(prompt, /Initial configured policy/);
      }
    }
  }
});
