// Shared by setup.mjs, backup.mjs and restore.mjs: where the workspace on this
// computer keeps its settings, how Docker is reached, the certificate, and the
// checks that prove the workspace answers as itself. macOS and Windows.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createECDH, X509Certificate } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const windows = process.platform === "win32";

/**
 * The one name every system resolves to itself. A name under .localhost reads
 * better but Windows does not resolve it (checked on a hosted Windows runner).
 */
export const HOST = "localhost";
export const home =
  process.env.WORKROOMS_HOME ||
  (windows
    ? join(
        process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"),
        "Workrooms Local Workspace",
      )
    : join(homedir(), "Library/Application Support/Workrooms Local Workspace"));
export const project = process.env.WORKROOMS_PROJECT || "workrooms";
export const settingsFile = join(home, ".env");
export const certs = join(home, "certs");
// Block's relay release 0.3.0 (block/buzz relay-v0.3.0, 75d38b6c2), by digest.
export const IMAGE =
  "ghcr.io/block/buzz@sha256:84f34c5b801192665b1a05939518d746f25184babf4d6e927d0de7e12e9c5674";
// The database and the live-status store, at the exact builds compose.yml
// names, so a later release under the same tag is never fetched in their place.
const POSTGRES =
  "postgres:17-alpine@sha256:d3244e8ce3f165ee3c93d9c4a4b1d0fe48b3a89e2287b717fdcbbde92d405065";
const REDIS =
  "redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe";
// Some registries serve a release by tag but reject a cold digest lookup.
// Cache the tagged images. Compose still selects the reviewed digests.
export const TAGS = [
  "ghcr.io/block/buzz:0.3.0",
  "caddy:2-alpine",
  POSTGRES,
  REDIS,
  "pgsty/mc:RELEASE.2026-09-16T00-00-00Z",
  "pgsty/silo:RELEASE.2026-09-16T00-00-00Z",
];

/** Already fetched for the database; also supplies tar for volume copies. */
export const TOOLS = POSTGRES;

/** Why this run stopped, for a caller that records the outcome on exit. */
export const failure = {};
export const fail = (message) => {
  failure.message = message;
  console.error(message);
  process.exit(1);
};
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Keys, with Node alone so the kit runs straight after a clone. Every key
// here is 32 bytes written as bech32 behind a prefix: NIP-19 uses "npub" for
// a public key, and age uses "age" and "age-secret-key-" for a backup key.
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const prefixWords = (prefix) => {
  const codes = [...prefix].map((letter) => letter.charCodeAt(0));
  return [
    ...codes.map((code) => code >> 5),
    0,
    ...codes.map((code) => code & 31),
  ];
};
function bech32Checksum(words) {
  let check = 1;
  for (const word of words) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ word;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach(
      (generator, bit) => {
        if ((top >>> bit) & 1) check ^= generator;
      },
    );
  }
  return check;
}

/** The 32 bytes (as hex) of a key written with this prefix, or undefined if
 * the text is not one. */
export function bech32Decode(prefix, text) {
  const body = text.slice(prefix.length + 1);
  if (
    !text.startsWith(`${prefix}1`) ||
    !/^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/.test(body)
  )
    return undefined;
  const words = [...body].map((letter) => BECH32.indexOf(letter));
  if (bech32Checksum([...prefixWords(prefix), ...words]) !== 1)
    return undefined;
  // 52 five-bit words carry 256 bits and four padding bits, which are zero.
  const bits = words
    .slice(0, 52)
    .reduce((all, word) => (all << 5n) | BigInt(word), 0n);
  if (bits & 0xfn) return undefined;
  return (bits >> 4n).toString(16).padStart(64, "0");
}

export function bech32Encode(prefix, hex) {
  const bits = BigInt(`0x${hex}`) << 4n;
  const words = Array.from({ length: 52 }, (_, index) =>
    Number((bits >> BigInt(5 * (51 - index))) & 31n),
  );
  const check =
    bech32Checksum([...prefixWords(prefix), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const sum = Array.from(
    { length: 6 },
    (_, index) => (check >>> (5 * (5 - index))) & 31,
  );
  return `${prefix}1${[...words, ...sum].map((word) => BECH32[word]).join("")}`;
}

/** The 64-character hex public key in an npub, or undefined if it is not one. */
export const decodeNpub = (text) => bech32Decode("npub", text);
export const encodeNpub = (hex) => bech32Encode("npub", hex);

/** The public key (hex) of a secret key (hex), as Nostr writes it. */
export function publicKey(secret) {
  const pair = createECDH("secp256k1");
  pair.setPrivateKey(Buffer.from(secret, "hex"));
  return pair.getPublicKey("hex", "compressed").slice(2);
}

export function newSecretKey() {
  const pair = createECDH("secp256k1");
  pair.generateKeys();
  return pair.getPrivateKey("hex").padStart(64, "0");
}

// Docker Desktop's own copy of the command, which is there even when the
// installer has not yet put it on PATH.
const dockerRoot = windows
  ? join(process.env.ProgramFiles || "C:/Program Files", "Docker/Docker")
  : "/Applications/Docker.app";
const dockerApp = windows ? join(dockerRoot, "Docker Desktop.exe") : dockerRoot;
const dockerBin = windows
  ? join(dockerRoot, "resources/bin/docker.exe")
  : `${dockerRoot}/Contents/Resources/bin/docker`;
const dockerPath = existsSync(dockerBin) ? dockerBin : "docker";
const dockerEnv = (extra = {}) => ({
  ...process.env,
  ...extra,
  PATH: `${dirname(dockerPath)}${delimiter}${process.env.PATH}`,
});

/**
 * Runs docker. `capture` returns stdout; `from` and `to` are open files used
 * as its input and output; otherwise output goes to the terminal.
 */
export function docker(
  args,
  { capture = false, env, from, to, check = true } = {},
) {
  const result = spawnSync(dockerPath, args, {
    stdio: [from ?? "ignore", to ?? (capture ? "pipe" : "inherit"), "inherit"],
    env: dockerEnv(env),
    encoding: "utf8",
  });
  if (result.error) {
    if (!check) return undefined;
    fail(`Could not run Docker: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (!check) return undefined;
    failure.message ??= `Docker could not finish: docker ${args
      .filter((word) => !word.includes(home))
      .slice(0, 6)
      .join(" ")}`;
    process.exit(result.status ?? 1);
  }
  return capture ? result.stdout : "";
}

const engineUp = () =>
  spawnSync(dockerPath, ["info", "--format", "{{.ServerVersion}}"], {
    stdio: "ignore",
    env: dockerEnv(),
  }).status === 0;

/** Starts Docker Desktop if it is installed and stopped, then waits for it. */
export async function ensureDocker() {
  if (engineUp()) return;
  if (!existsSync(dockerApp))
    fail(
      "Docker Desktop is not installed. Install it from https://www.docker.com/products/docker-desktop/, open it once so its owner can accept the terms, then run this again.",
    );
  console.log("Starting Docker Desktop…");
  if (windows)
    spawn(dockerApp, [], { detached: true, stdio: "ignore" }).unref();
  else spawnSync("/usr/bin/open", ["-ga", dockerApp]);
  for (let waited = 0; waited < 180; waited += 3) {
    if (engineUp()) return;
    await sleep(3_000);
  }
  fail(
    "Docker Desktop did not finish starting. Open Docker Desktop, finish anything it asks for, then run this again.",
  );
}

/** True when Docker Desktop is set to open when its owner signs in. */
export function dockerStartsAtLogin() {
  try {
    const file = windows
      ? join(
          process.env.APPDATA || join(homedir(), "AppData/Roaming"),
          "Docker/settings-store.json",
        )
      : join(
          homedir(),
          "Library/Group Containers/group.com.docker/settings-store.json",
        );
    return JSON.parse(readFileSync(file, "utf8")).AutoStart === true;
  } catch {
    return undefined;
  }
}

export function readSettings() {
  if (!existsSync(settingsFile)) return undefined;
  return Object.fromEntries(
    readFileSync(settingsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
}

export function writeSettings(values) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(
    settingsFile,
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`,
    { mode: 0o600 },
  );
}

/** The address lines of the settings for a port on this computer. */
export function addressSettings(port) {
  const authority = `${HOST}:${port}`;
  return {
    BUZZ_DOMAIN: authority,
    RELAY_URL: `wss://${authority}`,
    BUZZ_MEDIA_BASE_URL: `https://${authority}/media`,
    BUZZ_MEDIA_SERVER_DOMAIN: authority,
    BUZZ_CORS_ORIGINS: `https://${authority}`,
    WORKROOMS_PORT: String(port),
  };
}

/** The workspace's files live beside its settings, so it keeps running if the
 * source checkout moves. */
export function placeFiles() {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // Git on Windows may check these out with Windows line endings, which
  // the programs reading them inside Docker need not accept.
  for (const [source, name] of [
    ["../local-community/compose.yml", "compose.yml"],
    ["./compose.solo.yml", "compose.solo.yml"],
    ["./Caddyfile", "Caddyfile"],
  ])
    writeFileSync(
      join(home, name),
      readFileSync(new URL(source, import.meta.url), "utf8").replaceAll(
        "\r\n",
        "\n",
      ),
    );
}

/** Removes only what this kit wrote, for a restore that did not finish. */
export function removeFiles() {
  for (const name of ["compose.yml", "compose.solo.yml", "Caddyfile", ".env"])
    rmSync(join(home, name), { force: true });
  rmSync(certs, { recursive: true, force: true });
}

export function compose(args, options = {}) {
  const settings = readSettings();
  return docker(
    [
      "compose",
      "-p",
      project,
      "--env-file",
      settingsFile,
      "-f",
      join(home, "compose.yml"),
      "-f",
      join(home, "compose.solo.yml"),
      ...args,
    ],
    { ...options, env: { ...settings, WORKROOMS_ENV: settingsFile } },
  );
}

const leafFile = join(certs, "workspace.crt");
const authorityFile = join(certs, "authority.crt");

/** Days until the workspace's certificate expires, or 0 without one. */
export function certificateDaysLeft() {
  if (!existsSync(leafFile) || !existsSync(authorityFile)) return 0;
  const until = new X509Certificate(readFileSync(leafFile)).validToDate;
  return Math.floor((until.getTime() - Date.now()) / 86_400_000);
}

/** macOS ships OpenSSL. On Windows, Git for Windows carries one, and Git is
 * what fetched this checkout. */
function opensslPath() {
  if (!windows) return "/usr/bin/openssl";
  try {
    const core = execFileSync("git", ["--exec-path"], { encoding: "utf8" });
    const bundled = resolve(core.trim(), "../../../usr/bin/openssl.exe");
    if (existsSync(bundled)) return bundled;
  } catch {
    // Fall through to whatever PATH offers.
  }
  return "openssl";
}

/**
 * Makes the certificate for HOST. A one-off authority signs it and its private
 * key is deleted before this returns, so the authority this computer is later
 * asked to trust can never vouch for any other name. macOS accepts at most
 * 825 days.
 */
export function makeCertificate() {
  const work = mkdtempSync(join(tmpdir(), "workrooms-cert-"));
  const tool = opensslPath();
  const openssl = (args) =>
    execFileSync(tool, args, { cwd: work, stdio: "pipe" });
  try {
    const made = new Date().toISOString().slice(0, 10);
    // LibreSSL (macOS) ignores -subj when the config sets prompt = no, so
    // each certificate's name lives in its own config.
    const config = (file, name, extensions) =>
      writeFileSync(
        join(work, file),
        `[req]\ndistinguished_name = name\nprompt = no\n[name]\nCN = ${name}\n[extensions]\n${extensions}\n`,
      );
    config(
      "authority.cnf",
      `Workrooms on this computer ${made}`,
      "basicConstraints = critical, CA:TRUE, pathlen:0\nkeyUsage = critical, keyCertSign\nsubjectKeyIdentifier = hash",
    );
    config(
      "workspace.cnf",
      HOST,
      `basicConstraints = critical, CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:${HOST}\nauthorityKeyIdentifier = keyid`,
    );
    const key = (name) =>
      openssl([
        "ecparam",
        "-name",
        "prime256v1",
        "-genkey",
        "-noout",
        "-out",
        name,
      ]);
    key("authority.key");
    openssl([
      "req",
      "-x509",
      "-new",
      "-key",
      "authority.key",
      "-sha256",
      "-days",
      "820",
      "-config",
      "authority.cnf",
      "-extensions",
      "extensions",
      "-out",
      "authority.crt",
    ]);
    key("workspace.key");
    openssl([
      "req",
      "-new",
      "-key",
      "workspace.key",
      "-config",
      "workspace.cnf",
      "-out",
      "workspace.csr",
    ]);
    openssl([
      "x509",
      "-req",
      "-in",
      "workspace.csr",
      "-CA",
      "authority.crt",
      "-CAkey",
      "authority.key",
      "-CAcreateserial",
      "-sha256",
      "-days",
      "820",
      "-extfile",
      "workspace.cnf",
      "-extensions",
      "extensions",
      "-out",
      "workspace.crt",
    ]);
    rmSync(join(work, "authority.key"));
    mkdirSync(certs, { recursive: true, mode: 0o700 });
    for (const name of ["authority.crt", "workspace.crt", "workspace.key"])
      copyFileSync(join(work, name), join(certs, name));
    chmodSync(join(certs, "workspace.key"), 0o600);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** True when this login trusts the workspace's certificate for HTTPS. */
export function certificateTrusted() {
  if (windows)
    // Builds the chain against the Windows certificate stores, as the app does.
    return (
      spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$c = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($env:WORKROOMS_CERTIFICATE); $chain = [System.Security.Cryptography.X509Certificates.X509Chain]::new(); $chain.ChainPolicy.RevocationMode = 'NoCheck'; if ($chain.Build($c)) { exit 0 }; exit 1",
        ],
        {
          stdio: "ignore",
          env: { ...process.env, WORKROOMS_CERTIFICATE: leafFile },
        },
      ).status === 0
    );
  return (
    spawnSync(
      "/usr/bin/security",
      ["verify-cert", "-c", leafFile, "-p", "ssl", "-n", HOST, "-L", "-q"],
      { stdio: "ignore" },
    ).status === 0
  );
}

/**
 * Asks the system to trust the workspace's authority for this login only.
 * macOS asks the person for their password or Touch ID; Windows shows a
 * security warning with Yes and No.
 */
export function trustCertificate() {
  const [tool, args] = windows
    ? ["certutil.exe", ["-user", "-addstore", "Root", authorityFile]]
    : [
        "/usr/bin/security",
        [
          "add-trusted-cert",
          "-r",
          "trustRoot",
          "-p",
          "ssl",
          "-k",
          join(homedir(), "Library/Keychains/login.keychain-db"),
          authorityFile,
        ],
      ];
  return spawnSync(tool, args, { stdio: "inherit" }).status === 0;
}

/** Trusts the certificate unless this login already does. `retry` says how
 * to try again if the person declines. */
export function ensureTrusted(retry) {
  if (process.env.WORKROOMS_TRUST === "skip" || certificateTrusted()) return;
  console.log(
    `${
      windows
        ? "Windows will now show a security warning about installing a certificate; its owner chooses Yes."
        : "macOS will now ask for this Mac's password or Touch ID."
    } It is asking to trust the certificate that keeps the connection to ${HOST} private.`,
  );
  if (!trustCertificate() || !certificateTrusted())
    fail(
      `The certificate was not trusted, so the app could not connect. ${retry}`,
    );
}

/** One HTTPS request to the workspace, verified against its own authority. */
export function reach(port, path, { method = "GET", headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        host: HOST,
        port,
        path,
        method,
        headers,
        ca: readFileSync(authorityFile),
        timeout: 10_000,
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    call.on("timeout", () => call.destroy(new Error("timed out")));
    call.on("error", reject);
    call.end(body);
  });
}

/**
 * What the app's first connection depends on, checked from this computer: the
 * address answers as this workspace, refuses an anonymous read and hides its
 * operator routes.
 */
export async function checkWorkspace(port, identity) {
  const origin = `https://${HOST}:${port}`;
  let self;
  for (let waited = 0; waited <= 60 && self !== identity; waited += 3) {
    self = await reach(port, "/", {
      headers: { Accept: "application/nostr+json" },
    }).then(
      (answer) => JSON.parse(answer.text).self,
      () => undefined,
    );
    if (self !== identity) await sleep(3_000);
  }
  if (self !== identity)
    fail(
      `${origin} is not answering as this workspace. Run the same command again.`,
    );
  const anonymous = await reach(port, "/query", { method: "POST", body: "{}" });
  if (anonymous.status !== 401)
    fail(
      `Expected ${origin} to refuse an anonymous read, got ${anonymous.status}.`,
    );
  const operator = await reach(port, "/operator/communities");
  if (operator.status !== 404)
    fail(`Expected ${origin} to hide operator routes, got ${operator.status}.`);
  return origin;
}
