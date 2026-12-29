/**
 * Strict XML reader for untrusted libvirt documents (a restored backup).
 *
 * The regex helpers used on domain XML only understand the layout libvirt
 * writes. A hand-made document can say the same thing to libvirt in a form
 * they do not see: `</hostdev >`, `dev = '/dev/sda'`, `&#47;etc/shadow`, a
 * decoy inside a comment. canonicalizeXml() rewrites a document into the one
 * form the helpers know (no comment, no spaces around "=", entities decoded
 * then re-escaped, plain closing tags) and refuses what it cannot represent.
 */

export interface XmlElement {
  name: string;
  attrs: Array<{ name: string; value: string; quote: string }>;
  children: Array<XmlElement | string>;
}

const MAX_XML_CHARS = 4 * 1024 * 1024;
const MAX_DEPTH = 64;
const NAME = "[A-Za-z_][A-Za-z0-9_.:-]*";
const OPEN_TAG = new RegExp(`<(${NAME})((?:\\s+${NAME}\\s*=\\s*(?:"[^"<]*"|'[^'<]*'))*)\\s*(/?)>`, "y");
const CLOSE_TAG = new RegExp(`</(${NAME})\\s*>`, "y");
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeEntities(raw: string): string {
  return raw.replace(/&([^;&\s]{0,16});?/g, (full, body: string) => {
    if (full.endsWith(";")) {
      if (NAMED_ENTITIES[body]) return NAMED_ENTITIES[body];
      const m = body.match(/^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/);
      const code = m ? parseInt(m[1] ?? m[2], m[1] ? 16 : 10) : NaN;
      if (code >= 0x20 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
      if (code === 9 || code === 10 || code === 13) return String.fromCharCode(code);
    }
    throw new Error(`Unsupported XML entity '${full.slice(0, 20)}'`);
  });
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, "&quot;").replace(/'/g, "&apos;")
    .replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
}

/** Parse a whole document; throws on anything outside plain elements, attributes and text. */
export function parseStrictXml(source: string): XmlElement {
  if (source.length > MAX_XML_CHARS) throw new Error("XML document too large");
  const xml = source.replace(/^\ufeff/, "").replace(/^\s*<\?xml\b[^>]*\?>/, "");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml)) throw new Error("XML document contains control characters");
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let at = 0;
  while (at < xml.length) {
    const next = xml.indexOf("<", at);
    const textEnd = next < 0 ? xml.length : next;
    if (textEnd > at) {
      const text = decodeEntities(xml.slice(at, textEnd));
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(text);
      else if (text.trim()) throw new Error("Malformed XML: text outside the root element");
      at = textEnd;
      continue;
    }
    if (xml.startsWith("<!--", at)) {
      const end = xml.indexOf("-->", at + 4);
      if (end < 0) throw new Error("Malformed XML: unterminated comment");
      at = end + 3;
      continue;
    }
    CLOSE_TAG.lastIndex = at;
    const close = CLOSE_TAG.exec(xml);
    if (close) {
      const open = stack.pop();
      if (!open || open.name !== close[1]) throw new Error(`Malformed XML: unexpected </${close[1]}>`);
      at = CLOSE_TAG.lastIndex;
      continue;
    }
    OPEN_TAG.lastIndex = at;
    const open = OPEN_TAG.exec(xml);
    // Also refuses <!DOCTYPE>, <![CDATA[ and processing instructions.
    if (!open) throw new Error(`Malformed or unsupported XML near '${xml.slice(at, at + 40).replace(/\s+/g, " ")}'`);
    const element: XmlElement = { name: open[1], attrs: [], children: [] };
    for (const m of open[2].matchAll(new RegExp(`(${NAME})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`, "g"))) {
      if (element.attrs.some((a) => a.name === m[1])) throw new Error(`Malformed XML: duplicate attribute ${m[1]}`);
      element.attrs.push({ name: m[1], value: decodeEntities(m[2] ?? m[3] ?? ""), quote: m[2] !== undefined ? "\"" : "'" });
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(element);
    else if (root) throw new Error("Malformed XML: several root elements");
    else root = element;
    if (!open[3]) {
      stack.push(element);
      if (stack.length > MAX_DEPTH) throw new Error("XML document nested too deeply");
    }
    at = OPEN_TAG.lastIndex;
  }
  if (stack.length > 0 || !root) throw new Error("Malformed XML: unterminated document");
  return root;
}

export function serializeXml(element: XmlElement): string {
  const attrs = element.attrs.map((a) => ` ${a.name}=${a.quote}${escapeAttribute(a.value)}${a.quote}`).join("");
  if (element.children.length === 0) return `<${element.name}${attrs}/>`;
  const body = element.children.map((child) => (typeof child === "string" ? escapeText(child) : serializeXml(child))).join("");
  return `<${element.name}${attrs}>${body}</${element.name}>`;
}

export function canonicalizeXml(source: string): string {
  return serializeXml(parseStrictXml(source));
}

export function childElements(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((c): c is XmlElement => typeof c !== "string" && (name === undefined || c.name === name));
}

export function attributeOf(element: XmlElement, name: string): string | undefined {
  return element.attrs.find((a) => a.name === name)?.value;
}
