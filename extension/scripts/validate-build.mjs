import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
const sourceManifest = JSON.parse(readFileSync(resolve(root, "manifest.json"), "utf8"));
const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const requiredFiles = [
    "manifest.json",
    "sidebar.html",
    "sidebar.js",
    "background.js",
    "icons/icon16.png",
    "icons/icon48.png",
    "icons/icon128.png",
];

const failures = [];
for (const file of requiredFiles) {
    if (!existsSync(resolve(dist, file))) failures.push(`Missing dist/${file}`);
}

if (sourceManifest.version !== packageJson.version) {
    failures.push(`Version mismatch: manifest ${sourceManifest.version}, package ${packageJson.version}`);
}

const textFiles = ["manifest.json", "sidebar.html", "sidebar.js", "background.js"]
    .filter(file => existsSync(resolve(dist, file)))
    .map(file => readFileSync(resolve(dist, file), "utf8"))
    .join("\n");

if (/gaptuber\.vercel\.app/i.test(textFiles)) failures.push("Legacy Vercel hostname remains in build");
if (/http:\/\/localhost/i.test(textFiles)) failures.push("Localhost endpoint remains in production build");
if (/<script[^>]+src=["']https?:\/\//i.test(textFiles)) failures.push("Remote script found in extension pages");
if (/<link[^>]+href=["']https?:\/\//i.test(textFiles)) failures.push("Remote stylesheet found in extension pages");

if (failures.length) {
    console.error(`Extension validation failed:\n- ${failures.join("\n- ")}`);
    process.exit(1);
}

console.log(`Extension ${sourceManifest.version} validated: ${requiredFiles.length} required files, no remote code or development endpoints.`);
