import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { unzipSync } from "fflate";

const CRX_MAGIC = "Cr24";
const CRX3_VERSION = 3;

function readVarint(buffer, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buffer.byteLength) {
    const byte = buffer[pos++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, pos];
    shift += 7;
  }
  throw Error("truncated CRX3 protobuf varint");
}

function extensionIdFromPublicKeyBytes(derBytes) {
  const hex = createHash("sha256").update(derBytes).digest("hex").slice(0, 32);
  return hex.replace(/[0-9a-f]/gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

export function extractCrx3PublicKeyBase64(buffer, expectedExtensionId) {
  if (buffer.byteLength < 16 || buffer.subarray(0, 4).toString("ascii") !== CRX_MAGIC) {
    throw Error("invalid CRX archive magic");
  }
  const version = buffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw Error(`unsupported CRX format version: ${version}`);
  }
  const headerLength = buffer.readUInt32LE(8);
  const header = buffer.subarray(12, 12 + headerLength);
  let targetId = expectedExtensionId ?? null;
  const candidateKeys = [];

  let pos = 0;
  while (pos < header.byteLength) {
    const [tag, nextPos] = readVarint(header, pos);
    pos = nextPos;
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 2) {
      const [len, start] = readVarint(header, pos);
      const payload = header.subarray(start, start + len);
      pos = start + len;
      if (fieldNumber === 10000 && !targetId) {
        let sPos = 0;
        while (sPos < payload.byteLength) {
          const [sTag, sNext] = readVarint(payload, sPos);
          sPos = sNext;
          if ((sTag & 7) === 2) {
            const [sLen, sStart] = readVarint(payload, sPos);
            const idBytes = payload.subarray(sStart, sStart + sLen);
            sPos = sStart + sLen;
            if (Math.floor(sTag / 8) === 1 && idBytes.byteLength === 16) {
              targetId = idBytes
                .toString("hex")
                .replace(/[0-9a-f]/gu, (digit) =>
                  String.fromCharCode(97 + Number.parseInt(digit, 16)),
                );
            }
          } else if ((sTag & 7) === 0) {
            [, sPos] = readVarint(payload, sPos);
          } else {
            break;
          }
        }
      } else if (fieldNumber === 2 || fieldNumber === 3) {
        let pPos = 0;
        while (pPos < payload.byteLength) {
          const [pTag, pNext] = readVarint(payload, pPos);
          pPos = pNext;
          if ((pTag & 7) === 2) {
            const [pLen, pStart] = readVarint(payload, pPos);
            const keyBytes = payload.subarray(pStart, pStart + pLen);
            pPos = pStart + pLen;
            if (Math.floor(pTag / 8) === 1 && keyBytes.byteLength > 0) {
              candidateKeys.push(keyBytes);
            }
          } else if ((pTag & 7) === 0) {
            [, pPos] = readVarint(payload, pPos);
          } else {
            break;
          }
        }
      }
    } else if (wireType === 0) {
      [, pos] = readVarint(header, pos);
    } else {
      break;
    }
  }

  if (targetId) {
    const matched = candidateKeys.find(
      (keyBytes) => extensionIdFromPublicKeyBytes(keyBytes) === targetId,
    );
    if (matched) return matched.toString("base64");
  }
  return candidateKeys.at(-1)?.toString("base64") ?? null;
}

export function stripCrx3Header(buffer) {
  if (buffer.byteLength < 16 || buffer.subarray(0, 4).toString("ascii") !== CRX_MAGIC) {
    throw Error("invalid CRX archive magic");
  }
  const version = buffer.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw Error(`unsupported CRX format version: ${version}`);
  }
  const headerLength = buffer.readUInt32LE(8);
  const zipOffset = 12 + headerLength;
  if (headerLength === 0 || zipOffset >= buffer.byteLength) {
    throw Error(`invalid CRX3 header length: ${headerLength}`);
  }
  return buffer.subarray(zipOffset);
}

export async function extractZipBuffer(zipBuffer, destination) {
  const entries = unzipSync(new Uint8Array(zipBuffer));
  await mkdir(destination, { recursive: true });
  for (const [rawName, bytes] of Object.entries(entries)) {
    if (rawName.endsWith("/")) continue;
    const clean = normalize(rawName).replace(/^(\.\.(\/|\\|$))+/u, "");
    if (!clean || clean.startsWith("/") || clean.includes("..")) {
      throw Error(`unsafe archive entry path: ${rawName}`);
    }
    const target = join(destination, clean);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}

export async function extractCrx3File(crxPath, destination, expectedExtensionId) {
  const raw = await readFile(crxPath);
  const zipSlice = stripCrx3Header(raw);
  await extractZipBuffer(zipSlice, destination);
  const manifestPath = join(destination, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!manifest.key) {
    const keyBase64 = extractCrx3PublicKeyBase64(raw, expectedExtensionId);
    if (keyBase64) {
      manifest.key = keyBase64;
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    }
  }
}

export async function extractZipFile(zipPath, destination) {
  const raw = await readFile(zipPath);
  await extractZipBuffer(raw, destination);
}

export function extensionIdFromManifestKey(manifestKeyBase64) {
  if (typeof manifestKeyBase64 !== "string" || !manifestKeyBase64.trim()) {
    throw Error("manifest key must be a non-empty base64 string");
  }
  const derBytes = Buffer.from(manifestKeyBase64, "base64");
  if (!derBytes.byteLength) {
    throw Error("manifest key decoded to empty buffer");
  }
  return extensionIdFromPublicKeyBytes(derBytes);
}
