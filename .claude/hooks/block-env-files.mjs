// PreToolUse hook: keeps Claude away from env files. Best effort for Bash, not a sandbox.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const ENV_FILE = /^([\w-]*\.env|\.env(rc)?([.*?[{].*)?|\.e(nv?)?[*?[].*)$/i;
// Plain recursive grep reads ignored files too, unlike rg and git grep
const RECURSIVE_GREP = /(^|[|;&(\n])\s*grep\s[^|;&\n]*?(?<=\s)(-[a-z]*r[a-z]*|--(dereference-)?recursive)(?=\s|$)/i;
const TEMPLATE = /\.(example|template)$/i;
const NOT_FILES = new Set(["process.env", "meta.env"]);

const isEnvFile = path => {
    const name = basename(path);
    return ENV_FILE.test(name) && !TEMPLATE.test(name) && !NOT_FILES.has(name);
};

const { tool_input: input = {} } = JSON.parse(readFileSync(0, "utf8"));
const candidates = [
    input.file_path,
    input.path,
    ...(input.glob?.split(/[{},]+/) ?? []),
    ...(input.command?.split(/[\s'"`=<>|;&(){},:]+/) ?? []),
];
const hit = candidates.find(candidate => candidate && isEnvFile(candidate));

if (RECURSIVE_GREP.test(input.command ?? "")) {
    console.error("Blocked: recursive grep can read env files. Use rg or git grep.");
    process.exit(2);
}

if (hit) {
    console.error(`Blocked: ${hit} is an env file with secrets. Use .env.example for variable names.`);
    process.exit(2);
}
