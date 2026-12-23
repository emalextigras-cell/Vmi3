// Vérifie l'intégrité du vendor SheetJS chargé par balise script.
// SHA-256 constaté à l'audit du 23 décembre 2026, version 0.20.3.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const expected = "cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41";
const data = readFileSync("public/vendor/xlsx.full.min.js");
const actual = createHash("sha256").update(data).digest("hex");
if (actual !== expected) {
  console.error(`Vendor SheetJS modifié : ${actual} != ${expected}`);
  process.exit(1);
}
console.log("Vendor SheetJS : empreinte conforme.");
