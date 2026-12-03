// Decompress a .tar.bz2 file to a .tar file (no system bzip2 required).
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import bz2 from "unbzip2-stream";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  process.stderr.write("usage: extract-bz2.mjs <input.tar.bz2> <output.tar>\n");
  process.exit(1);
}

await pipeline(createReadStream(inputPath), bz2(), createWriteStream(outputPath));
