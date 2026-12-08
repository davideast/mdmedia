import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import React, { createElement, type ReactElement } from "react";
import { ChatUserMessage } from "../../studio/src/components/chat/chat-user-message";
import type { ChatEntityReference } from "../../studio/src/lib/chat/types";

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

const noop = () => {};
const actions = {
  messageId: "msg_1",
  isCopied: false,
  isNarrating: false,
  onCopy: noop,
  onToggleNarrate: noop,
};

describe("ChatUserMessage", () => {
  const quoted =
    "> 5 of 7 steps before publishing are still open.\n> 2 of 12 required steps\n\nThat is **so much** info.\nWe need one focus.";

  it("renders the message as markdown: quotes, emphasis and typed line breaks", () => {
    const html = renderToStaticMarkup(
      createElement(ChatUserMessage, { messageKey: "msg_1", text: quoted, actions }),
    );
    expect(html).toContain("<blockquote");
    expect(html).not.toContain("&gt; 5 of 7");
    expect(html).toContain("5 of 7 steps before publishing are still open.");
    expect(html).toMatch(/<strong[^>]*>so much<\/strong>/);
    // Both quoted lines and both plain lines stay on their own lines.
    expect(html.match(/<br\/?>/g)?.length).toBe(2);
  });

  it("offers copy and narrate under the bubble", () => {
    const html = renderToStaticMarkup(
      createElement(ChatUserMessage, { messageKey: "msg_1", text: "Make it blue", actions }),
    );
    expect(html).toContain('data-chat-action="copy"');
    expect(html).toContain('aria-label="Copy message"');
    expect(html).toContain('data-chat-action="narrate"');
    expect(html).toContain('aria-label="Narrate message"');
    // The buttons sit after the bubble, not inside it.
    expect(html.indexOf("data-chat-actions")).toBeGreaterThan(html.indexOf("Make it blue"));
  });

  it("reflects copied and narrating states", () => {
    const html = renderToStaticMarkup(
      createElement(ChatUserMessage, {
        messageKey: "msg_1",
        text: "Make it blue",
        actions: { ...actions, isCopied: true, isNarrating: true },
      }),
    );
    expect(html).toContain('aria-label="Copied message"');
    expect(html).toContain('aria-label="Pause narration"');
    expect(html).toContain('aria-pressed="true"');
  });

  it("renders the bubble alone when no actions are given or there is no text", () => {
    const pending = renderToStaticMarkup(
      createElement(ChatUserMessage, { messageKey: "queued", text: "Make it blue" }),
    );
    expect(pending).toContain("Make it blue");
    expect(pending).not.toContain("data-chat-action=");

    const slashOnly = renderToStaticMarkup(
      createElement(ChatUserMessage, { messageKey: "msg_2", text: "", slashCommand: "analyze", actions }),
    );
    expect(slashOnly).toContain("/analyze");
    expect(slashOnly).not.toContain("data-chat-action=");
  });

  it("keeps inline Studio item chips in place within the sentence", () => {
    const reference = {
      kind: "narration",
      id: "nar_1",
      title: "The overnight process",
      uri: "mdmedia://narration/nar_1",
      href: "/library/nar_1",
      composerToken: "#The overnight process",
    } as unknown as ChatEntityReference;
    const html = renderToStaticMarkup(
      createElement(ChatUserMessage, {
        messageKey: "msg_3",
        text: "Shorten #The overnight process by half",
        references: [reference],
        actions,
      }),
    );
    expect(html).toContain("Shorten ");
    expect(html).toContain("The overnight process");
    expect(html).toContain(" by half");
    expect(html).toContain('data-chat-action="copy"');
  });
});
