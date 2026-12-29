/**
 * /etc/network/interfaces when a network card becomes the port of a bridge.
 * Its own stanza has to go: at the next boot both the card and the bridge
 * would take the host address, the kernel answers through the card, which no
 * longer receives anything, and the server is unreachable. The lines are
 * commented with a marker, so that deleting the bridge gives them back.
 */

const marker = (uplink: string) => `#virtua-uplink ${uplink}# `;
const STANZA = /^\s*(iface|mapping|auto|allow-\S+|source|source-directory|template|no-auto-down|no-scripts|rename)\s/;

export function disableUplinkStanzas(content: string, uplink: string): string {
  const own = (name: string | undefined) => name === uplink || !!name?.startsWith(`${uplink}:`);
  let inside = false;
  let continued = false;
  return content.split("\n").map((line) => {
    if (!continued && STANZA.test(line)) {
      const [keyword, ...names] = line.trim().split(/\s+/);
      // `auto eno1` stays: Virtua declares eno1 as a plain port. Aliases disappear.
      if (keyword === "iface") inside = own(names[0]);
      else inside = /^(auto|allow-.*|no-auto-down|no-scripts)$/.test(keyword) && names.length > 0 && names.every((name) => name !== uplink && own(name));
    }
    const wasInside = inside;
    continued = /\\$/.test(line);
    return wasInside && line.trim() && !line.trim().startsWith("#") ? `${marker(uplink)}${line}` : line;
  }).join("\n");
}

export function restoreUplinkStanzas(content: string, uplink: string): string {
  return content.split("\n").map((line) => (line.startsWith(marker(uplink)) ? line.slice(marker(uplink).length) : line)).join("\n");
}
