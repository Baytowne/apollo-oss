// Runs before every test file: keep pi-natives' add-on cache (and its pruning of older versions) out of ~/.omp.
import { join } from "node:path";

process.env.PI_NATIVES_DIR = join(import.meta.dir, "..", "node_modules", ".cache", "pi-natives");
