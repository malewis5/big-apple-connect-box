// Pure-TypeScript QR code (Version 4-L, mask 0) and printable sticker SVG
// generator for resident box URLs.
//
// Version 4-L uses a single Reed-Solomon block (80 data codewords, 20 ECC
// codewords) and holds up to 78 UTF-8 bytes — comfortably fitting
// `https://www.bigappleconnect.com/b/<22-char-128-bit-token>` (56 bytes) as
// well as longer self-hosted municipal URLs.

const SIZE = 33;
const DATA_WORDS = 80;
const ECC_WORDS = 20;
const MAX_BYTES = 78;
const FORMAT = 0x77c4; // Error correction L (01), mask 0 (000)
const QUIET = 4;

export const QR_VIEWBOX_SIZE = SIZE + 2 * QUIET;

function gfMultiply(a: number, b: number): number {
  let value = 0;
  while (b) {
    if (b & 1) value ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
    b >>>= 1;
  }
  return value;
}

function encodeCodewords(text: string): number[] {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0 || bytes.length > MAX_BYTES) {
    throw new Error(
      `QR text must be 1..${MAX_BYTES} UTF-8 bytes (got ${bytes.length})`,
    );
  }

  const bits: number[] = [];
  const append = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };

  append(4, 4); // Byte mode
  append(bytes.length, 8);
  for (const byte of bytes) append(byte, 8);
  append(0, 4); // Terminator

  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let word = 0;
    for (let j = 0; j < 8; j += 1) {
      word = (word << 1) | (bits[i + j] ?? 0);
    }
    data.push(word);
  }
  for (let i = 0; data.length < DATA_WORDS; i += 1) {
    data.push(i % 2 === 0 ? 0xec : 0x11);
  }

  // Generator polynomial over GF(256) with 20 roots.
  let divisor = [1];
  for (let root = 1; divisor.length <= ECC_WORDS; root = gfMultiply(root, 2)) {
    divisor = [...divisor, 0].map(
      (value, i) => value ^ gfMultiply(divisor[i - 1] ?? 0, root),
    );
  }

  const remainder = [...data, ...Array<number>(ECC_WORDS).fill(0)];
  for (let i = 0; i < data.length; i += 1) {
    const lead = remainder[i];
    if (lead === 0) continue;
    for (let j = 0; j < divisor.length; j += 1) {
      remainder[i + j] ^= gfMultiply(divisor[j], lead);
    }
  }

  return [...data, ...remainder.slice(DATA_WORDS)];
}

export function qrSvgPath(text: string): string {
  const modules = Array.from({ length: SIZE }, () =>
    Array<boolean | null>(SIZE).fill(null),
  );
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && x < SIZE && y >= 0 && y < SIZE) modules[y][x] = dark;
  };

  // Timing patterns
  for (let i = 0; i < SIZE; i += 1) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }

  const squarePattern = (
    cx: number,
    cy: number,
    radius: number,
    isDark: (distance: number) => boolean,
  ) => {
    for (let dy = -radius; dy <= radius; dy += 1) {
      for (let dx = -radius; dx <= radius; dx += 1) {
        set(cx + dx, cy + dy, isDark(Math.max(Math.abs(dx), Math.abs(dy))));
      }
    }
  };

  // Three finder patterns + white separators
  for (const [cx, cy] of [
    [3, 3],
    [SIZE - 4, 3],
    [3, SIZE - 4],
  ]) {
    squarePattern(cx, cy, 4, (d) => d !== 2 && d !== 4);
  }

  // Version 4 alignment pattern at (26, 26)
  squarePattern(26, 26, 2, (d) => d !== 1);

  // Format information bits
  const formatBit = (i: number) => Boolean(FORMAT & (1 << i));
  for (let i = 0; i <= 5; i += 1) set(8, i, formatBit(i));
  set(8, 7, formatBit(6));
  set(8, 8, formatBit(7));
  set(7, 8, formatBit(8));
  for (let i = 9; i < 15; i += 1) set(14 - i, 8, formatBit(i));
  for (let i = 0; i < 8; i += 1) set(SIZE - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i += 1) set(8, SIZE - 15 + i, formatBit(i));
  set(8, SIZE - 8, true); // Dark module

  // Zigzag codeword placement with mask 0 ((x + y) % 2 === 0)
  const words = encodeCodewords(text);
  let bit = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right -= 1;
    for (let row = 0; row < SIZE; row += 1) {
      const y = ((right + 1) & 2) === 0 ? SIZE - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (modules[y][x] !== null) continue;
        const dark = Boolean((words[bit >>> 3] ?? 0) & (1 << (7 - (bit & 7))));
        set(x, y, dark !== ((x + y) % 2 === 0));
        bit += 1;
      }
    }
  }

  const parts: string[] = [];
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (modules[y][x]) {
        parts.push(`M${x + QUIET} ${y + QUIET}h1v1h-1z`);
      }
    }
  }
  return parts.join("");
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatDisplayUrl(url: string): string {
  return url.replace(/^https?:\/\/(?:www\.)?/i, "");
}

/**
 * Renders a printable sticker SVG containing the scannable QR code, the
 * human-readable resident URL for anyone who cannot scan, and the box_id
 * for asset tracking.
 */
export function renderBoxLabelSvg(opts: {
  boxId: string;
  url: string;
}): string {
  const path = qrSvgPath(opts.url);
  const scale = 6;
  const qrPx = QR_VIEWBOX_SIZE * scale; // 246px
  const topPad = 20;
  const width = 320;
  const qrX = (width - qrPx) / 2;
  const height = qrPx + topPad + 92;
  const displayUrl = formatDisplayUrl(opts.url);
  const urlFontSize =
    displayUrl.length > 56 ? 8 : displayUrl.length > 46 ? 9 : 10;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `  <rect width="${width}" height="${height}" rx="16" fill="#ffffff" stroke="#e4e4e7" stroke-width="2"/>`,
    `  <g transform="translate(${qrX}, ${topPad}) scale(${scale})">`,
    `    <rect width="${QR_VIEWBOX_SIZE}" height="${QR_VIEWBOX_SIZE}" fill="#ffffff"/>`,
    `    <path d="${path}" fill="#18181b" shape-rendering="crispEdges"/>`,
    `  </g>`,
    `  <text x="${width / 2}" y="${qrPx + topPad + 26}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="600" fill="#18181b">Scan to check your internet</text>`,
    `  <text x="${width / 2}" y="${qrPx + topPad + 48}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${urlFontSize}" fill="#3f3f46">${escapeXml(displayUrl)}</text>`,
    `  <text x="${width / 2}" y="${qrPx + topPad + 70}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" fill="#71717a">Box ${escapeXml(opts.boxId)}</text>`,
    `</svg>`,
    "",
  ].join("\n");
}
