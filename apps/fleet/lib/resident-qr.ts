const SIZE = 29;
const DATA_WORDS = 55;
// QR version 3-L, mask 0: one Reed–Solomon block and room for 53 bytes.
const ECC_WORDS = 15;
const FORMAT = 0x77c4;
const QUIET = 4;

export const RESIDENT_QR_SIZE = SIZE + 2 * QUIET;
export const residentUrl = (code: string) => `https://www.bigappleconnect.com/b/${code}`;

function multiply(a: number, b: number) {
  let value = 0;
  while (b) {
    if (b & 1) value ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
    b >>>= 1;
  }
  return value;
}

function codewords(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 53) throw new Error("Resident link exceeds QR code capacity");
  const bits: number[] = [];
  const append = (value: number, width: number) => {
    while (width--) bits.push((value >>> width) & 1);
  };
  append(4, 4); // Byte mode.
  append(bytes.length, 8);
  for (const byte of bytes) append(byte, 8);
  append(0, 4);

  const data = Array.from({ length: bits.length / 8 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let i = 0; data.length < DATA_WORDS; i++) data.push(i % 2 === 0 ? 0xec : 0x11);

  // Divide by the generator polynomial over GF(256); the remainder is parity.
  let divisor = [1];
  for (let root = 1; divisor.length <= ECC_WORDS; root = multiply(root, 2)) {
    divisor = [...divisor, 0].map((value, i) => value ^ multiply(divisor[i - 1] ?? 0, root));
  }
  const remainder = [...data, ...Array<number>(ECC_WORDS).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const lead = remainder[i];
    for (let j = 0; j < divisor.length; j++) remainder[i + j] ^= multiply(divisor[j], lead);
  }
  return [...data, ...remainder.slice(DATA_WORDS)];
}

export function residentQrPath(url: string) {
  const modules = Array.from({ length: SIZE }, () => Array<boolean | null>(SIZE).fill(null));
  const set = (x: number, y: number, dark: boolean) => {
    if (x >= 0 && x < SIZE && y >= 0 && y < SIZE) modules[y][x] = dark;
  };
  for (let i = 0; i < SIZE; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  const squarePattern = (x: number, y: number, radius: number, darkAt: (distance: number) => boolean) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) set(x + dx, y + dy, darkAt(Math.max(Math.abs(dx), Math.abs(dy))));
    }
  };
  for (const [x, y] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]]) {
    squarePattern(x, y, 4, (distance) => distance !== 2 && distance !== 4);
  }
  squarePattern(22, 22, 2, (distance) => distance !== 1);
  const formatBit = (i: number) => Boolean(FORMAT & (1 << i));
  for (let i = 0; i <= 5; i++) set(8, i, formatBit(i));
  set(8, 7, formatBit(6));
  set(8, 8, formatBit(7));
  set(7, 8, formatBit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, formatBit(i));
  for (let i = 0; i < 8; i++) set(SIZE - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i++) set(8, SIZE - 15 + i, formatBit(i));
  set(8, SIZE - 8, true);

  const words = codewords(url);
  let bit = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < SIZE; row++) {
      const y = ((right + 1) & 2) === 0 ? SIZE - 1 - row : row;
      for (const x of [right, right - 1]) {
        if (modules[y][x] !== null) continue;
        const dark = Boolean((words[bit >>> 3] ?? 0) & (1 << (7 - (bit & 7))));
        set(x, y, dark !== ((x + y) % 2 === 0));
        bit++;
      }
    }
  }

  return modules.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x + QUIET} ${y + QUIET}h1v1h-1z`] : [])).join("");
}
