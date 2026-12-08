import type { JSX } from "react";
import {
  formatChatRoutingDetail,
  formatChatRoutingLabel,
  type StoredChatMessage,
} from "@/lib/chat/types";

/**
 * A quiet line under an auto-routed reply naming the model that answered.
 * Replies from a hand-picked model render nothing.
 */
export function ChatRoutingNote({
  message,
}: {
  message: Pick<StoredChatMessage, "model" | "routing">;
}): JSX.Element | null {
  const label = formatChatRoutingLabel(message);
  if (!label || !message.routing) return null;
  return (
    <p
      data-chat-routing-note
      title={formatChatRoutingDetail(message.routing)}
      className="t-mono text-[11px] leading-none text-ink-faint"
    >
      {label}
    </p>
  );
}
