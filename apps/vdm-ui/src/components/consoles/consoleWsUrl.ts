/** Address of the VDM console relay for a single-use ticket. */
export function consoleWsUrl(ticket: string): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/vdm/ws/console?ticket=${encodeURIComponent(ticket)}`;
}
