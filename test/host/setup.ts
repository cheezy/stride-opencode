// What a real OpenCode needs around it: a pinned release, an environment and a
// configuration of its own, a project, and a proxy that notices calls to the
// outside (W3385).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { launch, type LaunchOptions } from "./processes";
import { TOKEN } from "./stride-server";

export type Host = "V1" | "V2";

export interface Release {
  version: string;
  url: string;
  sha256: string;
}

/**
 * The OpenCode releases the test runs in, from the project's own GitHub
 * releases. The checksums are the `digest` GitHub publishes for each file:
 * gh api repos/anomalyco/opencode/releases/tags/v<version>
 */
export const RELEASES: Record<Host, { version: string; assets: Record<string, [file: string, sha256: string]> }> = {
  V1: {
    version: "1.19.6",
    assets: {
      "darwin-arm64": ["opencode-darwin-arm64.zip", "c0be3f34dde2fdcb31b25120f303c6ed5b69b828f16e5e0fbecff21a882adda1"],
      "darwin-x64": ["opencode-darwin-x64.zip", "39aabb10005059f80f007a119a33405dcd46325300993eb6cbcc961c7243dd31"],
      "linux-arm64": ["opencode-linux-arm64.tar.gz", "5b68c1f4c5e75b4134e664cc8f36d634d64208d4fcfe5bcf3b48bab699c2dbac"],
      "linux-x64": ["opencode-linux-x64.tar.gz", "47734e08968b30cc22a0bffb6d9feeed76ad4aa743213a12122040392d09a057"],
    },
  },
  V2: {
    version: "2.6.7",
    assets: {
      "darwin-arm64": ["opencode-darwin-arm64.zip", "d9e33dc8611784f98bfdf290a43fa3cd08c6c3da81e241bea583fe09c728ce51"],
      "darwin-x64": ["opencode-darwin-x64.zip", "b13e35a091aa5660a878ec47f572665c954259de610bdcbbe8377f2a6ee9350c"],
      "linux-arm64": ["opencode-linux-arm64.tar.gz", "0dfa90d9c80b232d017b6d14432306e47ed491eb9e99efdf2a8c2b4e261ee184"],
      "linux-x64": ["opencode-linux-x64.tar.gz", "528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217"],
    },
  },
};

export function pinnedRelease(host: Host, platform = `${process.platform}-${process.arch}`): Release {
  const { version, assets } = RELEASES[host];
  const asset = assets[platform];
  if (!asset) throw new Error(`no OpenCode ${version} is pinned for ${platform}; add it to RELEASES in test/host/setup.ts`);
  const [file, sha256] = asset;
  return { version, url: `https://github.com/anomalyco/opencode/releases/download/v${version}/${file}`, sha256 };
}

/** Everything a run writes, below one temporary folder. The names are short because V2 opens sockets there. */
export interface Folders {
  root: string;
  home: string;
  tmp: string;
  project: string;
}

export function makeFolders(root: string): Folders {
  const folders = { root, home: join(root, "h"), tmp: join(root, "t"), project: join(root, "p") };
  for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true });
  return folders;
}

const xdg = ({ home }: Folders) => ({
  XDG_CONFIG_HOME: join(home, "c"),
  XDG_DATA_HOME: join(home, "d"),
  XDG_STATE_HOME: join(home, "s"),
  XDG_CACHE_HOME: join(home, "k"),
});

/** The folder of a program on this machine's PATH. */
function folderOf(program: string): string {
  const path = Bun.which(program);
  if (!path) throw new Error(`${program} is not on the PATH; the host test needs it`);
  return dirname(path);
}

/** The whole environment of OpenCode. Built from nothing, so no setting or credential of the user is in it. */
export function childEnv(folders: Folders, proxyUrl: string): Record<string, string> {
  const path = new Set([folderOf("git"), folderOf("curl"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  const off = ["AUTOUPDATE", "MODELS_FETCH", "LSP_DOWNLOAD", "DEFAULT_PLUGINS", "FILEWATCHER", "CLAUDE_CODE"];
  const proxies = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]);
  const local = "127.0.0.1,localhost,::1";
  return {
    PATH: [...path].join(delimiter),
    HOME: folders.home,
    TMPDIR: folders.tmp,
    ...xdg(folders),
    SHELL: "/bin/sh",
    TERM: "dumb",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...Object.fromEntries(off.map((name) => [`OPENCODE_DISABLE_${name}`, "1"])),
    // Without it the plugin asks GitHub for its own latest release.
    STRIDE_OPENCODE_VERSION_CHECK: "0",
    ...Object.fromEntries(proxies.map((name) => [name, proxyUrl])),
    NO_PROXY: local,
    no_proxy: local,
  };
}

/** OpenCode's configuration: this plugin, the local model, and nothing else. */
export function hostConfig(host: Host, pluginDir: string, modelUrl: string): Record<string, unknown> {
  const plugins = [pathToFileURL(pluginDir).href];
  const models = { fake: { name: "Fake", limit: { context: 100_000, output: 4000 } } };
  const settings = { baseURL: modelUrl, apiKey: "none" };
  if (host === "V1") {
    return {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      plugin: plugins,
      model: "fake/fake",
      small_model: "fake/fake",
      provider: { fake: { name: "Fake", npm: "@ai-sdk/openai-compatible", options: settings, models } },
    };
  }
  return {
    $schema: "https://opencode.ai/config.json",
    update: "disable",
    share: "disabled",
    plugins,
    model: "fake/fake",
    providers: { fake: { name: "Fake", package: "@opencode/ai/providers/openai-compatible", settings, models } },
  };
}

/** Writes the configuration into the temporary home, so OpenCode has nothing to write into the project. */
export function writeConfig(host: Host, folders: Folders, config: Record<string, unknown>): void {
  const dir = join(xdg(folders).XDG_CONFIG_HOME, "opencode");
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "opencode.json"), JSON.stringify(config, null, 2));
  if (host === "V2") return;
  // V1 installs the types of its plugin interface from npm into this folder
  // unless they look installed (packages/core/src/npm.ts at v1.19.6).
  const dependencies = { "@opencode-ai/plugin": RELEASES.V1.version };
  writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }));
}

/** What the refusing after_doing prints. */
export const GATE_TEXT = "host-test gate said no";

/** A git project with one commit, a .stride.md whose sections report to the Stride server, and its credentials file. */
export function writeProject({ project }: Folders, strideUrl: string, afterDoingFails: boolean): void {
  const report = `curl -fsS -X POST ${strideUrl}/hook -d "$HOOK_NAME $TASK_ID $TASK_IDENTIFIER"`;
  const section = (name: string, ...lines: string[]) => `## ${name}\n\n\`\`\`bash\n${lines.join("\n")}\n\`\`\`\n`;
  const write = (name: string, content: string) => writeFileSync(join(project, name), content);
  write("a.txt", "one\n");
  write(".gitignore", ".stride_auth.md\n");
  write(
    ".stride.md",
    [
      section("before_doing", report),
      section("after_doing", report, ...(afterDoingFails ? [`echo '${GATE_TEXT}' >&2; exit 3`] : [])),
      section("before_review", report),
    ].join("\n"),
  );
  write(".stride_auth.md", `- **API URL:** \`${strideUrl}\`\n- **API Token:** \`${TOKEN}\`\n`);
  const identity = ["-c", "user.name=Host test", "-c", "user.email=host-test@example.invalid"];
  for (const args of [["init", "-q"], ["add", "-A"], [...identity, "commit", "-q", "-m", "start"]]) {
    const env = { PATH: process.env.PATH, HOME: project, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = spawnSync("git", args, { cwd: project, env, encoding: "utf8" });
    if (git.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${git.stderr || git.error}`);
  }
}

export interface OutsideRecorder {
  url: string;
  /** The hosts a program tried to reach through the proxy. */
  calls: string[];
  stop(): Promise<void>;
}

/**
 * A proxy that lets nothing through and notes who asked. A program that ignores
 * the proxy variables is not seen here; OpenCode's own settings above keep it
 * from calling out in the first place.
 */
export async function startOutsideRecorder(): Promise<OutsideRecorder> {
  const calls: string[] = [];
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => {});
    socket.once("data", (data) => {
      // "CONNECT host:443 HTTP/1.1" or "GET http://host/path HTTP/1.1"
      const [method, target = ""] = data.toString("latin1").split(/\s/, 2);
      calls.push(method === "CONNECT" ? target : (URL.parse(target)?.host ?? "(unreadable)"));
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of open) socket.destroy();
      }),
  };
}

const allFiles = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

/** Downloads a release into `dir`, an empty folder, and gives the path of its program. */
export async function fetchRelease(
  release: Release,
  dir: string,
  limitMs: number,
  options: Omit<LaunchOptions, "cwd" | "logFile" | "limitMs">,
): Promise<string> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(limitMs)]);
  let bytes: Uint8Array;
  try {
    const response = await fetch(release.url, { signal });
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    bytes = await response.bytes();
  } catch (error) {
    options.signal.throwIfAborted();
    throw new Error(`OpenCode ${release.version} could not be downloaded from ${release.url}: ${(error as Error).message}`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== release.sha256) {
    throw new Error(`${release.url} has the checksum ${sha256}, not the pinned ${release.sha256}; it was not unpacked`);
  }

  const archive = join(dir, "archive");
  const files = join(dir, "files");
  const logFile = join(dir, "unpack.log");
  mkdirSync(files);
  writeFileSync(archive, bytes);
  // unzip for .zip, because GNU tar does not read it.
  const unpack = release.url.endsWith(".zip") ? ["unzip", "-q", archive, "-d", files] : ["tar", "-xf", archive, "-C", files];
  const { code } = await launch(unpack, { ...options, cwd: dir, logFile, limitMs });
  if (code !== 0) throw new Error(`${release.url} could not be unpacked: ${readFileSync(logFile, "utf8").trim()}`);
  const unpacked = allFiles(files);
  const program = unpacked.find((file) => file.endsWith("/opencode"));
  if (!program) {
    const names = unpacked.map((file) => file.slice(files.length + 1)).join(", ");
    throw new Error(`${release.url} holds no file named opencode; it holds: ${names || "nothing"}`);
  }
  return program;
}

/** What OpenCode printed and wrote to its own log files. */
export function readLogs(folders: Folders, outputFile: string): string {
  const { XDG_DATA_HOME, XDG_STATE_HOME } = xdg(folders);
  const logs = [XDG_DATA_HOME, XDG_STATE_HOME]
    .filter((dir) => existsSync(dir))
    .flatMap(allFiles)
    .filter((file) => file.endsWith(".log"));
  return [outputFile, ...logs].map((file) => readFileSync(file, "utf8")).join("\n");
}
