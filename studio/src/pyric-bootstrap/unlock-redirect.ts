/**
 * Sends an unpaired remote browser to Pyric's pairing page, then back here.
 *
 * Pyric refuses browsers on other devices until they pair, once per server start. Its
 * runtime chip reports that, but Studio's own sign-in only waits, so the page would show a
 * spinner with no explanation. Local pages never need to pair.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function unlockUrl(location: Pick<Location, "pathname" | "search">): string {
  return `/__pyric/unlock?next=${encodeURIComponent(location.pathname + location.search)}`;
}

export async function redirectWhenUnpaired(
  location: Pick<Location, "hostname" | "pathname" | "search" | "replace">,
  request: (url: string, init: RequestInit) => Promise<Pick<Response, "status">> = fetch,
): Promise<void> {
  if (LOOPBACK_HOSTS.has(location.hostname)) return;
  try {
    const { status } = await request("/__pyric/init.json", { method: "HEAD", cache: "no-store" });
    if (status === 401) location.replace(unlockUrl(location));
  } catch {
    // Offline: Pyric keeps retrying, and Studio's offline pages still work.
  }
}

if (typeof document !== "undefined" && process.env.NEXT_PUBLIC_PYRIC_HOSTED === "1") {
  void redirectWhenUnpaired(window.location);
}
