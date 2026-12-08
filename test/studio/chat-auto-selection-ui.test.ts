import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import React, { createElement, type ReactElement } from "react";
import { AutoModelNote, ChatRoutingNote } from "../../studio/src/components/chat/chat-routing-note";
import { ChatThoughtText } from "../../studio/src/components/chat/chat-thought-disclosure";
import {
  AUTO_CHAT_MODEL_OPTION,
  CHAT_MODELS,
  CHAT_MODEL_OPTIONS,
  CHAT_MODEL_SELECTIONS,
  DEFAULT_CHAT_MODEL,
  chatModelSelectionSettings,
  formatChatSelectionLabel,
  formatChatSelectorLabel,
  type ChatRoutingRecord,
} from "../../studio/src/lib/chat/types";
import { readSettings } from "../../studio/src/lib/settings";
import { DEFAULT_SETTINGS } from "../../studio/src/lib/types";

const studioReactDomServer = resolve(
  import.meta.dir,
  "../../studio/node_modules/react-dom/server.js",
);
if (!existsSync(studioReactDomServer)) {
  const req = createRequire(import.meta.url);
  const reactDomPkg = req("react-dom/package.json") as { version?: string };
  if (reactDomPkg.version && React.version !== reactDomPkg.version) {
    Object.defineProperty(React, "version", {
      value: reactDomPkg.version,
      configurable: true,
      writable: true,
    });
  }
}
const { renderToStaticMarkup } = (await import(
  existsSync(studioReactDomServer)
    ? "../../studio/node_modules/react-dom/server"
    : "react-dom/server"
)) as {
  renderToStaticMarkup: (element: ReactElement) => string;
};

const routed: ChatRoutingRecord = {
  mode: "auto",
  tier: "complex",
  toolsNeeded: true,
  answers: {
    reasoning: { score: 1.8, confidence: 0.9 },
    needsTools: { probability: 0.9, confidence: 0.9 },
  },
  fallbackReason: null,
  latencyMs: 210,
};

describe("Auto in the chat model picker", () => {
  it("is offered beside the catalog without joining it, and is not the default", () => {
    expect(CHAT_MODEL_SELECTIONS[0]).toBe("auto");
    expect(CHAT_MODEL_SELECTIONS.slice(1)).toEqual([...CHAT_MODELS]);
    expect((CHAT_MODELS as readonly string[]).includes("auto")).toBe(false);
    expect(CHAT_MODEL_OPTIONS.some((opt) => (opt.value as string) === "auto")).toBe(false);
    expect(AUTO_CHAT_MODEL_OPTION.label).toBe("Auto model");
    expect(DEFAULT_CHAT_MODEL).not.toBe("auto");
    expect(DEFAULT_SETTINGS.chatModelSelection).toBe(DEFAULT_CHAT_MODEL);
  });

  it("labels the composer trigger for auto and leaves model labels unchanged", () => {
    expect(formatChatSelectionLabel("auto", "auto")).toBe("Auto model");
    expect(formatChatSelectionLabel("auto", "high")).toBe("Auto model · High");
    for (const model of CHAT_MODELS) {
      expect(formatChatSelectionLabel(model, "medium")).toBe(
        formatChatSelectorLabel(model, "medium"),
      );
    }
  });
});

describe("Saving the chat model selection", () => {
  it("saves a hand-picked model as both the selection and the chat model", () => {
    for (const model of CHAT_MODELS) {
      expect(chatModelSelectionSettings(model)).toEqual({
        chatModelSelection: model,
        chatModel: model,
      });
    }
  });

  it("saves auto without touching the chat model other pickers read", () => {
    const patch = chatModelSelectionSettings("auto");
    expect(patch).toEqual({ chatModelSelection: "auto" });
    expect("chatModel" in patch).toBe(false);
  });

  it("round-trips through the stored settings map in both directions", () => {
    let stored: Record<string, unknown> = { ...readSettings(undefined) };
    expect(readSettings(stored).chatModelSelection).toBe(DEFAULT_CHAT_MODEL);

    stored = { ...stored, ...chatModelSelectionSettings("gemini-4-neon") };
    stored = JSON.parse(JSON.stringify(stored));
    expect(readSettings(stored).chatModelSelection).toBe("gemini-4-neon");
    expect(readSettings(stored).chatModel).toBe("gemini-4-neon");

    stored = { ...stored, ...chatModelSelectionSettings("auto") };
    stored = JSON.parse(JSON.stringify(stored));
    expect(readSettings(stored).chatModelSelection).toBe("auto");
    expect(readSettings(stored).chatModel).toBe("gemini-4-neon");

    stored = { ...stored, ...chatModelSelectionSettings("gemini-3.5-flash-lite") };
    stored = JSON.parse(JSON.stringify(stored));
    expect(readSettings(stored).chatModelSelection).toBe("gemini-3.5-flash-lite");
    expect(readSettings(stored).chatModel).toBe("gemini-3.5-flash-lite");
  });
});

describe("ChatRoutingNote", () => {
  it("names the model that answered an auto-routed reply, with the reason as a tooltip", () => {
    const html = renderToStaticMarkup(
      createElement(ChatRoutingNote, { message: { model: "gemini-4-neon", routing: routed } }),
    );
    expect(html).toContain("data-chat-routing-note");
    expect(html).toContain("Auto · gemini-4-neon");
    expect(html).toContain('title="Rated complex reasoning; needs Studio tools."');
  });

  it("explains a fallback to the default model", () => {
    const html = renderToStaticMarkup(
      createElement(ChatRoutingNote, {
        message: {
          model: "gemini-3.8-flash",
          routing: { ...routed, tier: null, toolsNeeded: null, answers: null, fallbackReason: "timeout" },
        },
      }),
    );
    expect(html).toContain("Auto · gemini-3.8-flash");
    expect(html).toContain("Used the default model because routing took too long.");
  });

  it("renders nothing for a reply from a hand-picked model", () => {
    expect(
      renderToStaticMarkup(createElement(ChatRoutingNote, { message: { model: "gemini-4-neon" } })),
    ).toBe("");
    expect(
      renderToStaticMarkup(
        createElement(ChatRoutingNote, { message: { model: "gemini-4-neon", routing: null } }),
      ),
    ).toBe("");
  });
});

describe("AutoModelNote", () => {
  it("names the model Auto model picked for a builder turn", () => {
    const html = renderToStaticMarkup(
      createElement(AutoModelNote, { autoModel: true, model: "gemini-3.8-flash" }),
    );
    expect(html).toContain("data-chat-routing-note");
    expect(html).toContain("Auto · gemini-3.8-flash");
  });

  it("renders nothing for a hand-picked model or an unknown model", () => {
    for (const props of [
      { autoModel: false, model: "gemini-3.8-flash" },
      { autoModel: undefined, model: "gemini-3.8-flash" },
      { autoModel: true, model: null },
    ]) {
      expect(renderToStaticMarkup(createElement(AutoModelNote, props))).toBe("");
    }
  });
});

describe("ChatThoughtText", () => {
  const thought =
    "**Eliminating Unnecessary Colors**\n\nI'm unifying the color scheme.\n\n- remove `bg-amber`\n- keep the *dark* palette";

  it("renders thought summaries as markdown, not as raw markup", () => {
    const html = renderToStaticMarkup(createElement(ChatThoughtText, { text: thought }));
    expect(html).not.toContain("**");
    expect(html).toMatch(/<strong[^>]*>Eliminating Unnecessary Colors<\/strong>/);
    expect(html).toContain("unifying the color scheme.");
    expect(html).toContain("<li");
    expect(html).toMatch(/<code[^>]*>bg-amber<\/code>/);
    expect(html).toMatch(/<em[^>]*>dark<\/em>/);
  });

  it("keeps the quiet thought type and plain text unchanged", () => {
    const html = renderToStaticMarkup(createElement(ChatThoughtText, { text: "Checking the timeline." }));
    expect(html).toContain("text-xs");
    expect(html).toContain("text-ink-muted");
    expect(html).toContain("Checking the timeline.");
  });
});
