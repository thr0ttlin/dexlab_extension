import * as vscode from 'vscode';
import * as fs from 'fs';
import { rename } from "fs/promises";
import { promises as fsp } from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as https from 'https';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { spawn } from 'child_process';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CONFIG_FILE = 'dexlab.config.json';
const SIGNING_KDF = 'PBKDF2-HMAC-SHA256';
const SIGNING_ITERATIONS = 600_000;
const SIGNING_KEY_BYTES = 32;
const MAX_DEX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_DEX_FILES = 64;
const DEXLAB_HOME = path.join(os.homedir(), '.dexlab');
const DEXLAB_CACHE = path.join(DEXLAB_HOME, 'cache');
const DEXLAB_TOOLS = path.join(DEXLAB_HOME, 'tools');
const DEXLAB_MANIFEST = path.join(DEXLAB_HOME, 'manifest.json');
const SIGNING_PROFILE_PATH = path.join(DEXLAB_HOME, 'signing', 'profile.json');
const SIGNING_SECRET_PREFIX = 'dexlab.signing.password.v2.';
const BAKSMALI_RELEASE_API = 'https://api.github.com/repos/baksmali/smali/releases/latest';
const DEX2JAR_RELEASE_API = 'https://api.github.com/repos/ThexXTURBOXx/dex2jar/releases/latest';

// GitHub release API for DexRunner APK
const DEXRUNNER_RELEASE_API =
  'https://api.github.com/repos/thr0ttlin/dexrunner/releases/latest';

// ADB broadcast action constants
const DEXRUNNER_PKG = 'com.thr0ttlin.dexrunner';
const DEFAULT_DEPLOY_PATH = '/sdcard/Android/data/com.thr0ttlin.dexrunner/files/';
const APP_PROCESS_DEPLOY_PATH = '/data/local/tmp/';
const APP_PROCESS_ENTRY_CLASS = 'payload.PayloadAppProcess';
const BROADCAST_ACTION_LOAD       = `${DEXRUNNER_PKG}.action.LOAD_BUNDLE`;
const BROADCAST_ACTION_RUN        = `${DEXRUNNER_PKG}.action.RUN_BUNDLE`;

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

interface ProjectConfig {
  pkg: string;
  sourceRoot: string;
  javaVersion: string;
  androidSdkVersion: string;
  buildToolsVersion: string;
  androidSdkRoot: string;
  javaHome: string;
  /** Path to APK/APKM/APKS/XAPK used as the compilation target */
  targetApk: string;
  /** Remote path on device where bundles are pushed */
  deployPath: string;
  /** ADB device serial (empty = first connected device) */
  adbSerial: string;
  /** Human-readable name of this POC, used in bundle metadata */
  namePOC: string;
  authorPOC: string;
  /** Entry class for the bundle (e.g. "payload.Payload") */
  entryClass: string;
  /** Entry method for the bundle (e.g. "run") */
  entryMethod: string;
  /** False creates an unsigned bundle, which DexRunner will ask to approve explicitly. */
  signBundles: boolean;
}

interface ProjectContext {
  root: string;
  configPath: string;
  config: ProjectConfig;
}

interface DexsFileDescriptor {
  file: string;
  size: number;
  sha256: string;
}

interface DexsBundleMeta {
  version: 2;
  namePOC: string;
  authorPOC: string;
  entryFile: string;
  entryPoint: string;
  method: string;
  classes: number;
  dexCount: number;
  date: string;
  signer?: {
    id: string;
    signerName: string;
    kdf: typeof SIGNING_KDF;
    salt: string;
    iterations: number;
  };
  files: DexsFileDescriptor[];
}

interface SigningProfile {
  version: 1;
  kdf: typeof SIGNING_KDF;
  salt: string;
  iterations: number;
  signerId: string;
  /** Human-readable signer identity; copied into signed bundle metadata. */
  signerName?: string;
  /** Local password verifier. It is not included in bundles. */
  passwordCheck: string;
}

interface ToolRecord {
  version: string;
  sourceUrl: string;
  relativePath: string;
  sha256: string;
  installedAt: string;
}

interface ToolManifest {
  schemaVersion: 1;
  tools: Record<string, ToolRecord>;
}

interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  digest?: string | null;
}

interface GitHubRelease {
  tag_name: string;
  assets: GitHubReleaseAsset[];
}

// ---------------------------------------------------------------------------
// Output channel
// ---------------------------------------------------------------------------

let output: vscode.OutputChannel;
let extensionContext: vscode.ExtensionContext;

// ---------------------------------------------------------------------------
// Activation / deactivation
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  output = vscode.window.createOutputChannel('DEXLab');
  void initializeDexlabHome().catch(error => output.appendLine(`DEXLab initialization warning: ${String(error)}`));

  context.subscriptions.push(
    output,

    // Palette-visible commands (only these two)
    vscode.commands.registerCommand('dexlab.createTemplate',         createTemplateWorkspace),
    vscode.commands.registerCommand('dexlab.createTemplateByTarget', createTemplateByTargetWorkspace),

    // Context-menu-only commands are exposed through the dexlab.config.json submenu.
    vscode.commands.registerCommand('dexlab.buildAndRun',        (uri?: vscode.Uri) => buildAndRunCommand(uri)),
    vscode.commands.registerCommand('dexlab.buildAndRunAppProcess', (uri?: vscode.Uri) => buildAndRunAppProcessCommand(uri)),
    vscode.commands.registerCommand('dexlab.build',              (uri?: vscode.Uri) => buildCommand(uri)),
    vscode.commands.registerCommand('dexlab.clean',              (uri?: vscode.Uri) => cleanCommand(uri)),
    vscode.commands.registerCommand('dexlab.disassemble',        (uri?: vscode.Uri) => disassembleCommand(uri)),
    vscode.commands.registerCommand('dexlab.prepareTarget',      (uri?: vscode.Uri) => prepareTargetCommand(uri)),
    vscode.commands.registerCommand('dexlab.bundle',             (uri?: vscode.Uri) => bundleCommand(uri)),
    vscode.commands.registerCommand('dexlab.deploy',             (uri?: vscode.Uri) => deployCommand(uri)),
    vscode.commands.registerCommand('dexlab.run',                (uri?: vscode.Uri) => runOnDeviceCommand(uri)),
    vscode.commands.registerCommand('dexlab.deployAppProcess',   (uri?: vscode.Uri) => deployAppProcessCommand(uri)),
    vscode.commands.registerCommand('dexlab.runAppProcess',      (uri?: vscode.Uri) => runAppProcessCommand(uri)),
    vscode.commands.registerCommand('dexlab.deployAndRunAppProcess', (uri?: vscode.Uri) => deployAndRunAppProcessCommand(uri)),
    vscode.commands.registerCommand('dexlab.installDexRunner',   (uri?: vscode.Uri) => installDexRunnerCommand(uri)),
  );
}

export function deactivate() {}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function getSystemUsername(): string {
  try {
    const username = os.userInfo().username.trim();
    if (username) return username;
  } catch {
    // Fall back to the standard environment variables if userInfo is unavailable.
  }

  const fallback = (process.env.USER || process.env.USERNAME || '').trim();
  return fallback || 'DEXLab';
}

function defaultConfig(): ProjectConfig {
  return {
    pkg: 'payload',
    sourceRoot: 'src/java',
    javaVersion: '21',
    androidSdkVersion: 'auto',
    buildToolsVersion: 'auto',
    androidSdkRoot: '',
    javaHome: '',
    targetApk: '',
    deployPath: DEFAULT_DEPLOY_PATH,
    adbSerial: '',
    namePOC: 'MyPOC',
    authorPOC: getSystemUsername(),
    entryClass: 'payload.Payload',
    entryMethod: 'run',
    signBundles: true,
  };
}

function pickString(raw: any, keys: string[], fallback: string): string {
  for (const key of keys) {
    const value = raw?.[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return fallback;
}

function pickBoolean(raw: any, keys: string[], fallback: boolean): boolean {
  for (const key of keys) {
    if (typeof raw?.[key] === 'boolean') return raw[key];
  }
  return fallback;
}

function normalizeConfig(raw: any): ProjectConfig {
  const base = defaultConfig();
  return {
    pkg:               pickString(raw, ['pkg'], base.pkg),
    sourceRoot:        pickString(raw, ['sourceRoot', 'source_root', 'src'], base.sourceRoot),
    javaVersion:       pickString(raw, ['javaVersion', 'java_version'], base.javaVersion),
    androidSdkVersion: pickString(raw, ['androidSdkVersion', 'android_sdk_version'], base.androidSdkVersion),
    buildToolsVersion: pickString(raw, ['buildToolsVersion', 'build_tools_version'], base.buildToolsVersion),
    androidSdkRoot:    pickString(raw, ['androidSdkRoot', 'android_sdk_root'], base.androidSdkRoot),
    javaHome:          pickString(raw, ['javaHome', 'java_home'], base.javaHome),
    targetApk:         pickString(raw, ['targetApk', 'target_apk'], base.targetApk),
    deployPath:        pickString(raw, ['deployPath', 'deploy_path'], base.deployPath),
    adbSerial:         pickString(raw, ['adbSerial', 'adb_serial'], base.adbSerial),
    namePOC:           pickString(raw, ['namePOC', 'name_poc'], base.namePOC),
    authorPOC:         pickString(raw, ['authorPOC', 'author_poc'], base.authorPOC),
    entryClass:        pickString(raw, ['entryClass', 'entry_class'], base.entryClass),
    entryMethod:       pickString(raw, ['entryMethod', 'entry_method'], base.entryMethod),
    signBundles:       pickBoolean(raw, ['signBundles', 'sign_bundles'], base.signBundles),
  };
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function ensureOutputVisible() { output.show(true); }

function showError(message: string) {
  output.appendLine(`ERROR: ${message}`);
  void vscode.window.showErrorMessage(message);
}

// ---------------------------------------------------------------------------
// File system helpers
// ---------------------------------------------------------------------------

async function exists(p: string): Promise<boolean> {
  try { await fsp.access(p); return true; } catch { return false; }
}

async function readJsonFile<T = any>(p: string): Promise<T> {
  return JSON.parse(await fsp.readFile(p, 'utf8')) as T;
}

async function writeJsonFile(p: string, value: unknown): Promise<void> {
  await fsp.writeFile(p, JSON.stringify(value, null, 2) + os.EOL, 'utf8');
}

async function collectFilesRecursive(dir: string, extension: string): Promise<string[]> {
  const result: string[] = [];
  if (!(await exists(dir))) return result;

  async function walk(current: string): Promise<void> {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && full.toLowerCase().endsWith(extension.toLowerCase())) {
        result.push(full);
      }
    }
  }

  await walk(dir);
  result.sort();
  return result;
}

// ---------------------------------------------------------------------------
// Project context resolution
// ---------------------------------------------------------------------------

async function findProjectRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    if (await exists(path.join(current, CONFIG_FILE))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveProjectContext(uri?: vscode.Uri): Promise<ProjectContext> {
  let startDir: string | undefined;

  if (uri) {
    const stat = await fsp.stat(uri.fsPath).catch(() => null);
    startDir = stat?.isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
  } else {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error('Open a workspace first, or run from the config file context menu.');
    startDir = folder.uri.fsPath;
  }

  if (!startDir) throw new Error('Unable to resolve the workspace directory.');
  const root = await findProjectRoot(startDir);
  if (!root) throw new Error(`Cannot find ${CONFIG_FILE} above: ${startDir}`);

  const configPath = path.join(root, CONFIG_FILE);
  const raw = await readJsonFile<any>(configPath).catch(() => ({}));

  // Remove deprecated per-project secrets and tool download URLs. Tool versions
  // and sources are now managed centrally under ~/.dexlab/tools/.
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    let migrated = false;
    let removedSigningSecret = false;
    let removedToolUrls = false;
    for (const legacyKey of ['bundleSecret', 'bundle_secret']) {
      if (Object.prototype.hasOwnProperty.call(raw, legacyKey)) {
        delete raw[legacyKey];
        migrated = true;
        removedSigningSecret = true;
      }
    }
    for (const legacyKey of ['baksmaliUrl', 'dex2jarUrl', 'url_baksmali_jar', 'url_dex2jar']) {
      if (Object.prototype.hasOwnProperty.call(raw, legacyKey)) {
        delete raw[legacyKey];
        migrated = true;
        removedToolUrls = true;
      }
    }
    if (migrated) {
      await writeJsonFile(configPath, raw);
      if (removedSigningSecret) output.appendLine(`Removed deprecated plaintext signing secret from ${configPath}`);
      if (removedToolUrls) output.appendLine(`Removed deprecated tool download URL settings from ${configPath}`);
    }
  }

  return { root, configPath, config: normalizeConfig(raw) };
}

// ---------------------------------------------------------------------------
// Build directory management
// ---------------------------------------------------------------------------

async function ensureBuildDirs(root: string): Promise<void> {
  await Promise.all([
    fsp.mkdir(path.join(root, 'build', 'classes'),   { recursive: true }),
    fsp.mkdir(path.join(root, 'build', 'dex'),       { recursive: true }),
    fsp.mkdir(path.join(root, 'build'), { recursive: true }),
    fsp.mkdir(path.join(root, 'build', 'smali'),     { recursive: true }),
  ]);
}

async function cleanBuild(root: string): Promise<void> {
  await fsp.rm(path.join(root, 'build'), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

function runProcess(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    output.appendLine('');
    output.appendLine(`> ${command} ${args.join(' ')}`);

    const shell = process.platform === 'win32' && /\.(bat|cmd)$/i.test(command);
    const child = spawn(command, args, { cwd, shell, env: process.env });

    child.stdout.on('data', (d) => output.append(d.toString()));
    child.stderr.on('data', (d) => output.append(d.toString()));
    child.on('error',  reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with code ${code}`));
    });
  });
}

// ---------------------------------------------------------------------------
// Tool path resolution
// ---------------------------------------------------------------------------

function resolveJavaBin(cfg: ProjectConfig, tool: 'java' | 'javac' | 'jar'): string {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  const javaHome = cfg.javaHome.trim() || process.env.JAVA_HOME || '';
  return javaHome ? path.join(javaHome, 'bin', exe) : exe;
}

function parseLocalPropertiesSdkDir(contents: string): string | null {
  const line = contents.split(/\r?\n/).find(item => /^\s*sdk\.dir\s*=/.test(item));
  if (!line) return null;
  const raw = line.slice(line.indexOf('=') + 1).trim();
  if (!raw) return null;
  // Java properties escape Windows separators and spaces.
  const decoded = raw.replace(/\\([\\ :#!=])/g, '$1');
  return path.resolve(decoded);
}

async function resolveSdkRoot(root: string, cfg: ProjectConfig): Promise<string> {
  const candidates: Array<{ source: string; value: string }> = [];
  if (cfg.androidSdkRoot.trim()) candidates.push({ source: 'dexlab.config.json', value: cfg.androidSdkRoot.trim() });

  const localProperties = path.join(root, 'local.properties');
  if (await exists(localProperties)) {
    const parsed = parseLocalPropertiesSdkDir(await fsp.readFile(localProperties, 'utf8'));
    if (parsed) candidates.push({ source: 'local.properties', value: parsed });
  }

  // ANDROID_HOME is the current canonical variable; ANDROID_SDK_ROOT is retained
  // as a compatibility fallback for existing Android Studio/Gradle setups.
  if (process.env.ANDROID_HOME) candidates.push({ source: 'ANDROID_HOME', value: process.env.ANDROID_HOME });
  if (process.env.ANDROID_SDK_ROOT) candidates.push({ source: 'ANDROID_SDK_ROOT', value: process.env.ANDROID_SDK_ROOT });

  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) candidates.push({
      source: 'Android Studio default', value: path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    });
  } else if (process.platform === 'darwin') {
    candidates.push({ source: 'Android Studio default', value: path.join(os.homedir(), 'Library', 'Android', 'sdk') });
  } else {
    candidates.push({ source: 'Android Studio default', value: path.join(os.homedir(), 'Android', 'Sdk') });
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.value);
    if (await exists(path.join(resolved, 'platform-tools')) || await exists(path.join(resolved, 'platforms')) || await exists(path.join(resolved, 'build-tools'))) {
      output.appendLine(`Android SDK: ${resolved} (source: ${candidate.source})`);
      return resolved;
    }
  }

  const tried = candidates.map(c => `${c.source}: ${c.value}`).join(os.EOL);
  throw new Error(`Android SDK was not found. Checked:${os.EOL}${tried}${os.EOL}Set androidSdkRoot in ${CONFIG_FILE} or ANDROID_HOME.`);
}

function parseVersionParts(v: string): number[] {
  return v.split('.').map(x => Number.parseInt(x, 10));
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = parseVersionParts(a), pb = parseVersionParts(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

async function resolveAndroidPlatform(root: string, cfg: ProjectConfig, sdkRoot: string): Promise<{ version: string; androidJar: string }> {
  const platformsDir = path.join(sdkRoot, 'platforms');
  const entries = await fsp.readdir(platformsDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  const platformCandidates = entries
    .filter(e => e.isDirectory() && /^android-\d+(?:-ext\d+)?$/.test(e.name))
    .map(e => e.name.replace(/^android-/, ''));
  const installed: string[] = [];
  for (const version of platformCandidates) {
    if (await exists(path.join(platformsDir, `android-${version}`, 'android.jar'))) installed.push(version);
  }

  const requested = cfg.androidSdkVersion.trim();
  let selected: string | undefined;
  if (requested && requested.toLowerCase() !== 'auto') {
    selected = requested.replace(/^android-/, '');
    if (!installed.includes(selected)) {
      throw new Error(`Android platform android-${selected} is not installed. Installed platforms: ${installed.join(', ') || 'none'}`);
    }
  } else {
    if (!installed.length) throw new Error(`No stable Android platforms found in: ${platformsDir}`);
    installed.sort((a, b) => {
      const pa = a.match(/^(\d+)(?:-ext(\d+))?$/)!;
      const pb = b.match(/^(\d+)(?:-ext(\d+))?$/)!;
      const apiDiff = Number(pb[1]) - Number(pa[1]);
      return apiDiff || Number(pb[2] ?? 0) - Number(pa[2] ?? 0);
    });
    selected = installed[0];
  }

  const androidJar = path.join(platformsDir, `android-${selected}`, 'android.jar');
  if (!(await exists(androidJar))) throw new Error(`android.jar not found: ${androidJar}`);
  output.appendLine(`Android platform selected: android-${selected}`);
  return { version: selected, androidJar };
}

async function resolveAndroidJar(root: string, cfg: ProjectConfig): Promise<string> {
  const sdkRoot = await resolveSdkRoot(root, cfg);
  return (await resolveAndroidPlatform(root, cfg, sdkRoot)).androidJar;
}

async function resolveLatestBuildToolsVersion(sdkRoot: string, requestedVersion = 'auto'): Promise<string> {
  const dir = path.join(sdkRoot, 'build-tools');
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  const exe = process.platform === 'win32' ? 'd8.bat' : 'd8';
  const candidates = entries
    .filter(e => e.isDirectory() && /^\d+(?:\.\d+)*$/.test(e.name))
    .map(e => e.name);
  const versions: string[] = [];
  for (const version of candidates) {
    if (await exists(path.join(dir, version, exe))) versions.push(version);
  }
  if (!versions.length) throw new Error(`No usable Android build-tools (d8) found in: ${dir}`);

  const requested = requestedVersion.trim();
  if (requested && requested.toLowerCase() !== 'auto') {
    if (!versions.includes(requested)) throw new Error(`Android build-tools ${requested} are not installed. Installed: ${versions.join(', ')}`);
    return requested;
  }

  versions.sort(compareVersionsDesc);
  return versions[0];
}

async function resolveD8(root: string, cfg: ProjectConfig): Promise<string> {
  const sdkRoot = await resolveSdkRoot(root, cfg);
  const version = await resolveLatestBuildToolsVersion(sdkRoot, cfg.buildToolsVersion);
  const exe = process.platform === 'win32' ? 'd8.bat' : 'd8';
  const d8 = path.join(sdkRoot, 'build-tools', version, exe);
  if (!(await exists(d8))) throw new Error(`d8 not found: ${d8}`);
  output.appendLine(`Android build-tools selected: ${version}`);
  return d8;
}

function adbArgs(cfg: ProjectConfig, ...args: string[]): string[] {
  return cfg.adbSerial.trim() ? ['-s', cfg.adbSerial.trim(), ...args] : [...args];
}

async function resolveAdb(root: string, cfg: ProjectConfig): Promise<string> {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  try {
    const sdkRoot = await resolveSdkRoot(root, cfg);
    const adb = path.join(sdkRoot, 'platform-tools', exe);
    if (await exists(adb)) return adb;
  } catch (e) {
    if (cfg.androidSdkRoot.trim()) throw e;
  }
  return exe;
}

// ---------------------------------------------------------------------------
// Download helper (with redirect following)
// ---------------------------------------------------------------------------

async function downloadFile(url: string, dest: string): Promise<void> {
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  async function fetchUrl(currentUrl: string, redirects: number): Promise<void> {
    if (redirects > 10) throw new Error('Too many redirects.');
    const parsedUrl = new URL(currentUrl);
    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`Refusing insecure download URL (HTTPS is required): ${currentUrl}`);
    }
    const lib = https;

    await new Promise<void>((resolve, reject) => {
      const req = lib.get(currentUrl, { headers: { 'User-Agent': 'DEXLab-VSCode' } }, (res) => {
        const code = res.statusCode ?? 0;

        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          resolve(fetchUrl(new URL(res.headers.location, currentUrl).toString(), redirects + 1));
          return;
        }

        if (code >= 400) {
          res.resume();
          reject(new Error(`HTTP ${code} from ${currentUrl}`));
          return;
        }

        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
        file.on('error', reject);
      });
      req.setTimeout(60_000, () => req.destroy(new Error(`Download timed out: ${currentUrl}`)));
      req.on('error', reject);
    });
  }

  await fetchUrl(url, 0);
}

// ---------------------------------------------------------------------------
// User-wide DEXLab home, managed tools and signing profile
// ---------------------------------------------------------------------------

async function initializeDexlabHome(): Promise<void> {
  await Promise.all([
    fsp.mkdir(DEXLAB_HOME, { recursive: true }),
    fsp.mkdir(DEXLAB_CACHE, { recursive: true }),
    fsp.mkdir(DEXLAB_TOOLS, { recursive: true }),
    fsp.mkdir(path.dirname(SIGNING_PROFILE_PATH), { recursive: true }),
  ]);

  if (!(await exists(DEXLAB_MANIFEST))) {
    await writeJsonFile(DEXLAB_MANIFEST, { schemaVersion: 1, tools: {} } satisfies ToolManifest);
  }

  output.appendLine(`DEXLab user data: ${DEXLAB_HOME}`);
  output.appendLine('Checking latest releases and preparing managed tools...');
  const results = await Promise.allSettled([ensureBaksmali(), ensureDex2jar()]);
  for (const [index, result] of results.entries()) {
    const name = index === 0 ? 'baksmali' : 'dex2jar';
    if (result.status === 'fulfilled') {
      output.appendLine(`Tool ${name}: ready (${result.value})`);
    } else {
      output.appendLine(`Tool ${name}: update check/install failed: ${String(result.reason)}`);
    }
  }
  await cleanManagedToolCache();
}

async function cleanManagedToolCache(): Promise<void> {
  const entries = await fsp.readdir(DEXLAB_CACHE, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    if (/^(?:baksmali-|dex-tools-|dex2jar-)/.test(entry.name)) {
      await fsp.rm(path.join(DEXLAB_CACHE, entry.name), { recursive: true, force: true });
    }
  }
}

async function loadToolManifest(): Promise<ToolManifest> {
  try {
    const manifest = await readJsonFile<ToolManifest>(DEXLAB_MANIFEST);
    if (manifest.schemaVersion === 1 && manifest.tools && typeof manifest.tools === 'object') return manifest;
  } catch { /* create a clean manifest below */ }
  return { schemaVersion: 1, tools: {} };
}

let manifestWriteQueue: Promise<void> = Promise.resolve();

function saveToolRecord(name: string, record: ToolRecord): Promise<void> {
  const save = manifestWriteQueue.then(async () => {
    const manifest = await loadToolManifest();
    manifest.tools[name] = record;
    const temporary = `${DEXLAB_MANIFEST}.${crypto.randomUUID()}.tmp`;
    try {
      await writeJsonFile(temporary, manifest);
      await fsp.rename(temporary, DEXLAB_MANIFEST);
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => undefined);
    }
  });
  manifestWriteQueue = save.catch(() => undefined);
  return save;
}

async function collectAllFilesRecursive(dir: string): Promise<string[]> {
  const files: string[] = [];
  if (!(await exists(dir))) return files;
  async function walk(current: string): Promise<void> {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  await walk(dir);
  return files.sort();
}

async function hashPath(targetPath: string): Promise<string> {
  const stat = await fsp.stat(targetPath);
  const hash = crypto.createHash('sha256');
  if (stat.isFile()) {
    hash.update(await fsp.readFile(targetPath));
  } else if (stat.isDirectory()) {
    const files = await collectAllFilesRecursive(targetPath);
    for (const file of files) {
      const relative = path.relative(targetPath, file).split(path.sep).join('/');
      const fileStat = await fsp.stat(file);
      hash.update(relative, 'utf8');
      hash.update(Buffer.from([0]));
      hash.update(String(fileStat.mode & 0o777), 'ascii');
      hash.update(Buffer.from([0]));
      hash.update(await fsp.readFile(file));
      hash.update(Buffer.from([0]));
    }
  } else {
    throw new Error(`Unsupported managed tool path: ${targetPath}`);
  }
  return hash.digest('hex');
}

async function isManagedToolCurrent(
  name: string,
  version: string,
  sourceUrl: string,
  absolutePath: string,
): Promise<boolean> {
  if (!(await exists(absolutePath))) return false;
  const manifest = await loadToolManifest();
  const record = manifest.tools[name];
  if (!record || record.version !== version || record.sourceUrl !== sourceUrl) return false;
  return (await hashPath(absolutePath)) === record.sha256;
}


async function fetchGitHubRelease(apiUrl: string): Promise<GitHubRelease> {
  return new Promise((resolve, reject) => {
    const requestUrl = (url: string, redirects: number): void => {
      if (redirects > 5) {
        reject(new Error(`Too many redirects while requesting ${apiUrl}`));
        return;
      }
      if (new URL(url).protocol !== 'https:') {
        reject(new Error(`Refusing insecure GitHub API URL: ${url}`));
        return;
      }

      const request = https.get(url, {
        headers: {
          'User-Agent': 'DEXLab-VSCode',
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      }, response => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          requestUrl(new URL(response.headers.location, url).toString(), redirects + 1);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`GitHub API returned HTTP ${status} for ${apiUrl}`));
          return;
        }

        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () => {
          try {
            const release = JSON.parse(Buffer.concat(chunks).toString('utf8')) as GitHubRelease;
            if (!release || typeof release.tag_name !== 'string' || !Array.isArray(release.assets)) {
              throw new Error('GitHub API response does not describe a release.');
            }
            resolve(release);
          } catch (error) {
            reject(new Error(`Unable to parse GitHub release metadata: ${String(error)}`));
          }
        });
        response.on('error', reject);
      });
      request.setTimeout(20_000, () => request.destroy(new Error(`GitHub API request timed out: ${apiUrl}`)));
      request.on('error', reject);
    };

    requestUrl(apiUrl, 0);
  });
}

function releaseVersion(release: GitHubRelease, toolName: string): string {
  const version = release.tag_name.replace(/^v/i, '');
  if (!/^\d+(?:\.\d+){1,3}$/.test(version)) {
    throw new Error(`Unexpected ${toolName} release tag: ${release.tag_name}`);
  }
  return version;
}

function findReleaseAsset(release: GitHubRelease, expectedNames: string[], toolName: string): GitHubReleaseAsset {
  const asset = release.assets.find(item => expectedNames.includes(item.name) && typeof item.browser_download_url === 'string');
  if (!asset) {
    throw new Error(`${toolName} release ${release.tag_name} does not contain any expected asset: ${expectedNames.join(', ')}.`);
  }
  return asset;
}

async function verifyReleaseAsset(asset: GitHubReleaseAsset, filePath: string): Promise<string> {
  const bytes = await fsp.readFile(filePath);
  const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (asset.digest) {
    const match = asset.digest.match(/^sha256:([0-9a-f]{64})$/i);
    if (!match) throw new Error(`Unsupported checksum format for ${asset.name}: ${asset.digest}`);
    if (actualHash !== match[1].toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${asset.name}. Expected ${match[1]}, got ${actualHash}.`);
    }
  }
  return actualHash;
}

async function getVerifiedInstalledTool(name: string): Promise<{ record: ToolRecord; absolutePath: string } | null> {
  const manifest = await loadToolManifest();
  const record = manifest.tools[name];
  if (!record || !record.relativePath || !record.sha256) return null;
  const absolutePath = path.resolve(DEXLAB_HOME, record.relativePath);
  if (!absolutePath.startsWith(path.resolve(DEXLAB_HOME) + path.sep)) return null;
  if (!(await exists(absolutePath))) return null;
  try {
    if ((await hashPath(absolutePath)) !== record.sha256) return null;
    return { record, absolutePath };
  } catch {
    return null;
  }
}

async function pruneOldToolVersions(name: 'baksmali' | 'dex2jar', keepVersion: string): Promise<void> {
  const toolRoot = path.join(DEXLAB_TOOLS, name);
  const entries = await fsp.readdir(toolRoot, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== keepVersion) {
      await fsp.rm(path.join(toolRoot, entry.name), { recursive: true, force: true });
    }
  }
}

let baksmaliReady: Promise<string> | null = null;
let dex2jarReady: Promise<string> | null = null;

function ensureBaksmali(): Promise<string> {
  if (!baksmaliReady) {
    baksmaliReady = installLatestBaksmali().catch(error => {
      baksmaliReady = null;
      throw error;
    });
  }
  return baksmaliReady;
}

function ensureDex2jar(): Promise<string> {
  if (!dex2jarReady) {
    dex2jarReady = installLatestDex2jar().catch(error => {
      dex2jarReady = null;
      throw error;
    });
  }
  return dex2jarReady;
}

function getSigningSecretKey(signerId: string): string {
  return `${SIGNING_SECRET_PREFIX}${signerId}`;
}

function calculateSignerId(salt: Buffer): string {
  const prefix = Buffer.from('DEXLAB-SIGNER-V2\0', 'utf8');
  return `sha256:${crypto.createHash('sha256').update(Buffer.concat([prefix, salt])).digest('hex')}`;
}

function deriveSigningKey(password: string, salt: Buffer, iterations: number): Buffer {
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, SIGNING_KEY_BYTES, 'sha256');
}

function calculatePasswordCheck(key: Buffer): string {
  return crypto.createHmac('sha256', key)
    .update(Buffer.from('DEXLAB-PASSWORD-CHECK-V2\0', 'utf8'))
    .digest('hex');
}

function verifyPasswordCheck(key: Buffer, expectedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const actual = Buffer.from(calculatePasswordCheck(key), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function promptNewSigningPassword(): Promise<string | undefined> {
  const password = await vscode.window.showInputBox({
    title: 'DEXLab signing profile',
    prompt: 'Create a strong signing passphrase. You will enter it once on each new DexRunner installation.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value: string) => value.length < 12 ? 'Use at least 12 characters; a longer passphrase is recommended.' : undefined,
  });
  if (password === undefined) return undefined;
  const confirmation = await vscode.window.showInputBox({
    title: 'Confirm signing passphrase',
    prompt: 'Enter the same passphrase again.',
    password: true,
    ignoreFocusOut: true,
  });
  if (confirmation === undefined) return undefined;
  if (password !== confirmation) throw new Error('Signing passphrases do not match. No signing profile was created.');
  return password;
}

async function promptSignerName(defaultName: string): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title: 'DEXLab signer identity',
    prompt: 'Display name shown in DexRunner -> Settings -> Trusted Signers. This name is included in signed bundle metadata.',
    value: defaultName.trim().slice(0, 80) || 'DEXLab',
    ignoreFocusOut: true,
    validateInput: (input: string) => {
      const name = input.trim();
      if (!name) return 'Enter a signer display name.';
      if (name.length > 80) return 'Signer name must be 80 characters or fewer.';
      return undefined;
    },
  });
  return value === undefined ? undefined : value.trim();
}

async function saveSigningProfile(profile: SigningProfile): Promise<void> {
  const temporary = `${SIGNING_PROFILE_PATH}.${crypto.randomUUID()}.tmp`;
  try {
    await writeJsonFile(temporary, profile);
    await fsp.rename(temporary, SIGNING_PROFILE_PATH);
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function getSigningKey(defaultSignerName: string): Promise<{ profile: SigningProfile; key: Buffer }> {
  if (!extensionContext) throw new Error('DEXLab extension context is not initialized.');
  await fsp.mkdir(path.dirname(SIGNING_PROFILE_PATH), { recursive: true });

  let profile: SigningProfile | null = null;
  if (await exists(SIGNING_PROFILE_PATH)) {
    profile = await readJsonFile<SigningProfile>(SIGNING_PROFILE_PATH);
    if (profile.version !== 1 || profile.kdf !== SIGNING_KDF || !Number.isInteger(profile.iterations) || profile.iterations < 100_000 || profile.iterations > 2_000_000) {
      throw new Error(`Unsupported or damaged signing profile: ${SIGNING_PROFILE_PATH}`);
    }
    const salt = Buffer.from(profile.salt, 'base64');
    if (salt.length < 16 || salt.length > 64 || calculateSignerId(salt) !== profile.signerId) {
      throw new Error('The DEXLab signing profile contains an invalid salt or signer ID.');
    }

    const currentSignerName = typeof profile.signerName === 'string' ? profile.signerName.trim() : '';
    if (!currentSignerName || currentSignerName.length > 80) {
      const signerName = await promptSignerName(defaultSignerName);
      if (signerName === undefined) throw new Error('Signer name setup cancelled.');
      profile = { ...profile, signerName };
      await saveSigningProfile(profile);
      output.appendLine(`Updated DEXLab signer display name: ${signerName}`);
    } else {
      profile = { ...profile, signerName: currentSignerName };
    }
  }

  if (!profile) {
    const password = await promptNewSigningPassword();
    if (password === undefined) throw new Error('Signing cancelled.');
    const signerName = await promptSignerName(defaultSignerName);
    if (signerName === undefined) throw new Error('Signer name setup cancelled.');
    const salt = crypto.randomBytes(16);
    const signerId = calculateSignerId(salt);
    const key = deriveSigningKey(password, salt, SIGNING_ITERATIONS);
    const newProfile: SigningProfile = {
      version: 1,
      kdf: SIGNING_KDF,
      salt: salt.toString('base64'),
      iterations: SIGNING_ITERATIONS,
      signerId,
      signerName,
      passwordCheck: calculatePasswordCheck(key),
    };
    await saveSigningProfile(newProfile);
    try {
      await extensionContext.secrets.store(getSigningSecretKey(signerId), password);
    } catch (error) {
      key.fill(0);
      throw new Error(`Unable to save the signing password in VS Code SecretStorage: ${String(error)}`);
    }
    output.appendLine(`Created DEXLab signing profile: ${signerId}`);
    return { profile: newProfile, key };
  }

  const secretKey = getSigningSecretKey(profile.signerId);
  let password = await extensionContext.secrets.get(secretKey);
  if (password) {
    const key = deriveSigningKey(password, Buffer.from(profile.salt, 'base64'), profile.iterations);
    if (verifyPasswordCheck(key, profile.passwordCheck)) return { profile, key };
    key.fill(0);
    await extensionContext.secrets.delete(secretKey);
    output.appendLine('Stored signing password did not match the signing profile; requesting it again.');
    password = undefined;
  }

  password = await vscode.window.showInputBox({
    title: 'DEXLab signing profile',
    prompt: 'Enter the existing DEXLab signing passphrase. Do not create a new one unless you intend to change signer identity.',
    password: true,
    ignoreFocusOut: true,
  });
  if (password === undefined) throw new Error('Signing cancelled.');

  const key = deriveSigningKey(password, Buffer.from(profile.salt, 'base64'), profile.iterations);
  if (!verifyPasswordCheck(key, profile.passwordCheck)) {
    key.fill(0);
    throw new Error('Incorrect DEXLab signing passphrase. The existing signer profile was not changed.');
  }
  await extensionContext.secrets.store(secretKey, password);
  return { profile, key };
}

// ---------------------------------------------------------------------------
// ZIP extraction helper (pure Node, no native deps)
// ---------------------------------------------------------------------------

/**
 * Minimal ZIP reader — extracts only stored/deflated entries matching a predicate.
 * Works for APK / APKM / APKS / XAPK / dex-tools ZIP.
 */
async function extractZip(
  zipPath: string,
  destDir: string,
  filter: (entryName: string) => boolean,
  flattenToDir = false,
): Promise<string[]> {
  const buf = await fsp.readFile(zipPath);
  const written: string[] = [];

  // Locate End-of-Central-Directory record
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) throw new Error(`Not a valid ZIP: ${zipPath}`);

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEntries = buf.readUInt16LE(eocdOffset + 10);

  let pos = cdOffset;
  for (let e = 0; e < cdEntries; e++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;

    const compression = buf.readUInt16LE(pos + 10);
    const compSize    = buf.readUInt32LE(pos + 20);
    const uncompSize  = buf.readUInt32LE(pos + 24);
    const nameLen     = buf.readUInt16LE(pos + 28);
    const extraLen    = buf.readUInt16LE(pos + 30);
    const commentLen  = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const entryName   = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

    pos += 46 + nameLen + extraLen + commentLen;

    if (!filter(entryName) || entryName.endsWith('/')) continue;

    // Read local file header to get actual data offset
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localNameLen  = buf.readUInt16LE(localOffset + 26);
    const dataOffset    = localOffset + 30 + localNameLen + localExtraLen;

    const compressed = buf.slice(dataOffset, dataOffset + compSize);
    let data: Buffer;

    if (compression === 0) {
      data = compressed;
    } else if (compression === 8) {
      data = zlib.inflateRawSync(compressed);
    } else {
      output.appendLine(`  [skip] unsupported compression ${compression}: ${entryName}`);
      continue;
    }

    if (data.length !== uncompSize) {
      output.appendLine(`  [warn] size mismatch for ${entryName}`);
    }

    const normalizedName = entryName.replace(/\\/g, '/');
    if (normalizedName.startsWith('/') || /^[A-Za-z]:/.test(normalizedName)
        || normalizedName.split('/').some(part => part === '..' || part === '')) {
      throw new Error(`Unsafe ZIP entry path: ${entryName}`);
    }
    const destName = flattenToDir ? path.basename(normalizedName) : normalizedName;
    const resolvedRoot = path.resolve(destDir);
    const destPath = path.resolve(resolvedRoot, destName);
    if (destPath !== resolvedRoot && !destPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`ZIP entry escapes extraction directory: ${entryName}`);
    }
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.writeFile(destPath, data);
    written.push(destPath);
  }

  return written;
}

// ---------------------------------------------------------------------------
// Managed tools: latest GitHub releases -> ~/.dexlab/tools
// ---------------------------------------------------------------------------

async function installLatestBaksmali(): Promise<string> {
  const installed = await getVerifiedInstalledTool('baksmali');
  try {
    const release = await fetchGitHubRelease(BAKSMALI_RELEASE_API);
    const version = releaseVersion(release, 'baksmali');
    const asset = findReleaseAsset(release, [
      `baksmali-${version}-fat-release.jar`,
      `baksmali-${version}-fat.jar`,
    ], 'baksmali');
    const relative = path.join('tools', 'baksmali', version, 'baksmali.jar');
    const jar = path.join(DEXLAB_HOME, relative);

    if (await isManagedToolCurrent('baksmali', version, asset.browser_download_url, jar)) {
      await pruneOldToolVersions('baksmali', version);
      return jar;
    }

    output.appendLine(`Installing latest baksmali ${version} from ${asset.browser_download_url}`);
    await fsp.mkdir(DEXLAB_CACHE, { recursive: true });
    const temporary = path.join(DEXLAB_CACHE, `baksmali-${version}-${crypto.randomUUID()}.download`);
    try {
      await downloadFile(asset.browser_download_url, temporary);
      const bytes = await fsp.readFile(temporary);
      if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        throw new Error('Downloaded baksmali file is not a valid ZIP/JAR archive.');
      }
      const sha256 = await verifyReleaseAsset(asset, temporary);
      await fsp.mkdir(path.dirname(jar), { recursive: true });
      await fsp.rm(jar, { force: true });
      await fsp.rename(temporary, jar);
      await saveToolRecord('baksmali', {
        version, sourceUrl: asset.browser_download_url, relativePath: relative,
        sha256, installedAt: new Date().toISOString(),
      });
      await pruneOldToolVersions('baksmali', version);
      output.appendLine(`Installed baksmali ${version}: ${jar}`);
      return jar;
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (installed) {
      await pruneOldToolVersions('baksmali', installed.record.version);
      output.appendLine(`WARNING: Unable to update baksmali; using verified ${installed.record.version}: ${String(error)}`);
      return installed.absolutePath;
    }
    throw error;
  }
}

async function installLatestDex2jar(): Promise<string> {
  const installed = await getVerifiedInstalledTool('dex2jar');
  const scriptName = process.platform === 'win32' ? 'd2j-dex2jar.bat' : 'd2j-dex2jar.sh';
  try {
    const release = await fetchGitHubRelease(DEX2JAR_RELEASE_API);
    const version = releaseVersion(release, 'dex2jar');
    const asset = findReleaseAsset(release, [
      `dex-tools-${version}.zip`,
      `dex-tools-v${version}.zip`,
    ], 'dex2jar');
    const relative = path.join('tools', 'dex2jar', version);
    const versionDir = path.join(DEXLAB_HOME, relative);
    const script = path.join(versionDir, scriptName);

    if (await isManagedToolCurrent('dex2jar', version, asset.browser_download_url, versionDir) && await exists(script)) {
      await pruneOldToolVersions('dex2jar', version);
      return script;
    }

    await fsp.mkdir(DEXLAB_CACHE, { recursive: true });
    const zipPath = path.join(DEXLAB_CACHE, `dex-tools-${version}-${crypto.randomUUID()}.zip`);
    const stageDir = path.join(DEXLAB_CACHE, `dex2jar-${version}-${crypto.randomUUID()}`);
    const nextDir = path.join(DEXLAB_CACHE, `dex2jar-${version}-${crypto.randomUUID()}.installing`);

    output.appendLine(`Installing latest dex2jar ${version} from ${asset.browser_download_url}`);
    try {
      await downloadFile(asset.browser_download_url, zipPath);
      const zipBytes = await fsp.readFile(zipPath);
      if (zipBytes.length < 4 || zipBytes.readUInt32LE(0) !== 0x04034b50) {
        throw new Error('Downloaded dex2jar file is not a valid ZIP archive.');
      }
      const zipSha256 = await verifyReleaseAsset(asset, zipPath);
      await fsp.mkdir(stageDir, { recursive: true });
      await extractZip(zipPath, stageDir, () => true, false);

      const extractedFiles = await collectAllFilesRecursive(stageDir);
      const scriptSource = extractedFiles.find(file => path.basename(file) === scriptName);
      if (!scriptSource) throw new Error(`dex2jar ${version} archive does not contain ${scriptName}.`);

      // Archives normally contain one top-level dex-tools-* directory. Support
      // both wrapped and flat layouts without copying files outside that root.
      const relativeScriptFromStage = path.relative(stageDir, scriptSource);
      const relativeParts = relativeScriptFromStage.split(path.sep);
      const sourceRoot = relativeParts.length > 1 ? path.join(stageDir, relativeParts[0]) : stageDir;
      const relativeScript = path.relative(sourceRoot, scriptSource);
      await copyDirRecursive(sourceRoot, nextDir);
      const stagedScript = path.join(nextDir, relativeScript);
      if (!(await exists(stagedScript))) throw new Error('dex2jar installation layout is incomplete.');

      if (process.platform !== 'win32') {
        for (const item of await collectFilesRecursive(nextDir, '.sh')) {
          await fsp.chmod(item, 0o755).catch(() => undefined);
        }
      }

      await fsp.mkdir(path.dirname(versionDir), { recursive: true });
      await fsp.rm(versionDir, { recursive: true, force: true });
      await fsp.rename(nextDir, versionDir);
      const installedScript = path.join(versionDir, relativeScript);
      const sha256 = await hashPath(versionDir);
      await saveToolRecord('dex2jar', {
        version, sourceUrl: asset.browser_download_url, relativePath: relative,
        sha256, installedAt: new Date().toISOString(),
      });
      await pruneOldToolVersions('dex2jar', version);
      output.appendLine(`Installed dex2jar ${version} (archive SHA-256: ${zipSha256}): ${installedScript}`);
      return installedScript;
    } finally {
      await Promise.all([
        fsp.rm(zipPath, { force: true }).catch(() => undefined),
        fsp.rm(stageDir, { recursive: true, force: true }).catch(() => undefined),
        fsp.rm(nextDir, { recursive: true, force: true }).catch(() => undefined),
      ]);
    }
  } catch (error) {
    if (installed) {
      const oldScript = path.join(installed.absolutePath, scriptName);
      if (await exists(oldScript)) {
        await pruneOldToolVersions('dex2jar', installed.record.version);
        output.appendLine(`WARNING: Unable to update dex2jar; using verified ${installed.record.version}: ${String(error)}`);
        return oldScript;
      }
    }
    throw error;
  }
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath  = path.join(src,  entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

// ---------------------------------------------------------------------------
// Build pipeline
// ---------------------------------------------------------------------------

async function compileJava(root: string, cfg: ProjectConfig): Promise<string> {
  const sourceRoot = path.join(root, cfg.sourceRoot);
  if (!(await exists(sourceRoot))) throw new Error(`Source root not found: ${sourceRoot}`);

  const javaFiles = await collectFilesRecursive(sourceRoot, '.java');
  if (!javaFiles.length) throw new Error(`No .java files found under: ${sourceRoot}`);

  const androidJar    = await resolveAndroidJar(root, cfg);
  const libsDir       = path.join(root, 'libs');
  const externalJars  = await collectFilesRecursive(libsDir, '.jar');
  const classesDir    = path.join(root, 'build', 'classes');
  const buildDir      = path.join(root, 'build');

  await fsp.mkdir(classesDir, { recursive: true });
  await fsp.mkdir(buildDir,   { recursive: true });

  const sourceListFile = path.join(buildDir, 'javac-sources.txt');
  await fsp.writeFile(sourceListFile, javaFiles.map(f => `"${f}"`).join(os.EOL), 'utf8');

  const classpath = [androidJar, ...externalJars].join(path.delimiter);
  const javac     = resolveJavaBin(cfg, 'javac');

  await runProcess(javac, [
    '--release', cfg.javaVersion,
    '-encoding', 'UTF-8',
    '-classpath', classpath,
    '-d', classesDir,
    `@${sourceListFile}`,
  ], root);

  return classesDir;
}

async function packageJar(root: string, cfg: ProjectConfig): Promise<string> {
  const classesDir   = path.join(root, 'build', 'classes');
  if (!(await exists(classesDir))) throw new Error('Classes directory does not exist.');

  const artifactsDir = path.join(root, 'build');
  await fsp.mkdir(artifactsDir, { recursive: true });

  const jarPath = path.join(artifactsDir, `${cfg.pkg}.jar`);
  await fsp.rm(jarPath, { force: true }).catch(() => undefined);

  await runProcess(resolveJavaBin(cfg, 'jar'), ['cf', jarPath, '-C', classesDir, '.'], root);
  return jarPath;
}

async function convertJarToDex(root: string, cfg: ProjectConfig, jarPath: string): Promise<string> {
  const d8         = await resolveD8(root, cfg);
  const androidJar = await resolveAndroidJar(root, cfg);
  const dexDir     = path.join(root, 'build', 'dex');

  await fsp.rm(dexDir,  { recursive: true, force: true });
  await fsp.mkdir(dexDir, { recursive: true });

  await runProcess(d8, ['--output', dexDir, '--classpath', androidJar, jarPath], root);
  await rename(`${dexDir}/classes.dex`, `${dexDir}/payload.dex`);
  return dexDir;
}

async function buildProject(root: string, cfg: ProjectConfig): Promise<void> {
  output.appendLine(`Building project at: ${root}`);
  await fsp.rm(path.join(root, 'build'), { recursive: true, force: true }).catch(() => undefined);
  await ensureBuildDirs(root);

  await compileJava(root, cfg);
  const jarPath = await packageJar(root, cfg);
  const dexDir  = await convertJarToDex(root, cfg, jarPath);

  output.appendLine(`Jar: ${jarPath}`);
  output.appendLine(`Dex: ${dexDir}`);
}

// ---------------------------------------------------------------------------
// DEX disassembly
// ---------------------------------------------------------------------------

async function disassembleDexFiles(root: string, cfg: ProjectConfig): Promise<void> {
  const baksmaliJar = await ensureBaksmali();
  const androidJar  = await resolveAndroidJar(root, cfg);
  const java        = resolveJavaBin(cfg, 'java');

  const dexDir   = path.join(root, 'build', 'dex');
  const smaliDir = path.join(root, 'build', 'smali');
  await fsp.rm(smaliDir, { recursive: true, force: true });
  await fsp.mkdir(smaliDir, { recursive: true });

  const dexFiles = await collectFilesRecursive(dexDir, '.dex');
  if (!dexFiles.length) throw new Error(`No .dex files in: ${dexDir}`);

  for (const dexFile of dexFiles) {
    const outDir = path.join(smaliDir, path.basename(dexFile, '.dex'));
    await fsp.mkdir(outDir, { recursive: true });
    await runProcess(java, [
      '-jar', baksmaliJar, 'disassemble',
      dexFile, '--output', outDir, '--classpath', androidJar,
    ], root);
  }
}

// ---------------------------------------------------------------------------
// .dexs bundle packaging
// ---------------------------------------------------------------------------

/**
 * Count total classes across all .dex files by scanning the DEX magic + class_defs_size field.
 * DEX format: magic[8] + checksum[4] + SHA1[20] + file_size[4] + header_size[4] + endian[4]
 *             + link_size[4] + link_off[4] + map_off[4] + string_ids_size[4] + ...
 *             + type_ids_size[4] + ... + class_defs_size at offset 96
 */
async function countClassesInDex(dexFile: string): Promise<number> {
  try {
    const fd  = await fsp.open(dexFile, 'r');
    const buf = Buffer.alloc(4);
    await fd.read(buf, 0, 4, 96); // class_defs_size at offset 96
    await fd.close();
    return buf.readUInt32LE(0);
  } catch {
    return 0;
  }
}

function dexSourceSort(a: string, b: string): number {
  const baseA = path.basename(a);
  const baseB = path.basename(b);
  if (baseA === 'payload.dex' && baseB !== 'payload.dex') return -1;
  if (baseB === 'payload.dex' && baseA !== 'payload.dex') return 1;

  const ordinal = (name: string): number => {
    if (name === 'payload.dex' || name === 'classes.dex') return 1;
    const match = name.match(/^classes(\d+)\.dex$/);
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const diff = ordinal(baseA) - ordinal(baseB);
  return diff || baseA.localeCompare(baseB);
}

/**
 * Builds a DEXRunner v2 archive. All input DEXes are renamed to the canonical
 * multidex sequence classes.dex, classes2.dex, ... before hashing and signing.
 */
async function packDexsBundle(root: string, cfg: ProjectConfig): Promise<string> {
  const dexDir = path.join(root, 'build', 'dex');
  const targetDexDir = path.join(root, 'libs', 'dex-target');
  const artifactsDir = path.join(root, 'build');
  await fsp.mkdir(artifactsDir, { recursive: true });

  const payloadDexFiles = (await collectFilesRecursive(dexDir, '.dex')).sort(dexSourceSort);
  if (!payloadDexFiles.length) throw new Error(`No payload DEX files to bundle in: ${dexDir}. Run Build first.`);
  const targetDexFiles = (await collectFilesRecursive(targetDexDir, '.dex')).sort(dexSourceSort);
  const sources = [...payloadDexFiles, ...targetDexFiles];
  if (sources.length > MAX_BUNDLE_DEX_FILES) throw new Error(`Bundle contains ${sources.length} DEX files; DexRunner supports at most ${MAX_BUNDLE_DEX_FILES}.`);

  let totalClasses = 0;
  const entries: Array<{ name: string; data: Buffer }> = [];
  const descriptors: DexsFileDescriptor[] = [];
  let totalBytes = 0;

  for (let index = 0; index < sources.length; index++) {
    const sourcePath = sources[index];
    const data = await fsp.readFile(sourcePath);
    if (data.length === 0 || data.length > MAX_DEX_ENTRY_BYTES) {
      throw new Error(`Invalid DEX size (${data.length} bytes): ${sourcePath}`);
    }

    const archiveName = index === 0 ? 'classes.dex' : `classes${index + 1}.dex`;
    if (!/^classes(?:[2-9]|[1-9][0-9]+)?\.dex$/.test(archiveName)) {
      throw new Error(`Internal error: invalid generated DEX filename ${archiveName}`);
    }

    totalBytes += data.length;
    if (totalBytes > MAX_BUNDLE_BYTES) throw new Error('DEX payload exceeds DexRunner 64 MiB uncompressed bundle limit.');

    totalClasses += await countClassesInDex(sourcePath);
    descriptors.push({
      file: archiveName,
      size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    });
    entries.push({ name: archiveName, data });
  }

  const signing = cfg.signBundles ? await getSigningKey(getSystemUsername()) : null;
  const meta: DexsBundleMeta = {
    version: 2,
    namePOC: cfg.namePOC,
    authorPOC: cfg.authorPOC,
    entryFile: 'classes.dex',
    entryPoint: cfg.entryClass,
    method: cfg.entryMethod,
    classes: totalClasses,
    dexCount: descriptors.length,
    date: new Date().toISOString(),
    ...(signing ? {
      signer: {
        id: signing.profile.signerId,
        signerName: signing.profile.signerName!,
        kdf: SIGNING_KDF,
        salt: signing.profile.salt,
        iterations: signing.profile.iterations,
      },
    } : {}),
    files: descriptors,
  };

  // These exact UTF-8 bytes are both signed and written as config.json.
  const configBytes = Buffer.from(JSON.stringify(meta, null, 2), 'utf8');
  const zipEntries: Array<{ name: string; data: Buffer }> = [
    { name: 'config.json', data: configBytes },
  ];

  if (signing) {
    try {
      const signature = crypto.createHmac('sha256', signing.key).update(configBytes).digest();
      if (signature.length !== 32) throw new Error('Unexpected HMAC-SHA256 signature length.');
      zipEntries.push({ name: 'signature.bin', data: signature });
    } finally {
      signing.key.fill(0);
    }
  }

  zipEntries.push(...entries);
  const archiveSize = zipEntries.reduce((sum, item) => sum + item.data.length, 0);
  if (archiveSize > MAX_BUNDLE_BYTES) {
    throw new Error(`Bundle contents total ${archiveSize} bytes; DexRunner limit is ${MAX_BUNDLE_BYTES} bytes.`);
  }
  if (configBytes.length > 1024 * 1024) throw new Error('config.json exceeds the 1 MiB DexRunner limit.');

  const bundlePath = path.join(artifactsDir, `${cfg.pkg}.dexs`);
  await writeDexsZip(bundlePath, zipEntries);
  const finalArchiveSize = (await fsp.stat(bundlePath)).size;
  if (finalArchiveSize > MAX_BUNDLE_BYTES) {
    await fsp.rm(bundlePath, { force: true });
    throw new Error(`Final ZIP archive is ${finalArchiveSize} bytes; DexRunner accepts at most ${MAX_BUNDLE_BYTES} bytes.`);
  }

  output.appendLine(`Bundle: ${bundlePath}`);
  output.appendLine(`  Format: v2${cfg.signBundles ? ' (signed)' : ' (unsigned)'}`);
  output.appendLine(`  Signer: ${signing?.profile.signerId ?? 'none'}`);
  output.appendLine(`  Classes: ${totalClasses}  DEX files: ${descriptors.length}`);
  return bundlePath;
}

/** Writes a minimal, uncompressed ZIP and preserves config/signature bytes exactly. */
async function writeDexsZip(
  dest: string,
  entries: Array<{ name: string; data: Buffer }>,
): Promise<void> {
  const parts: Buffer[] = [];
  const centralDir: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBytes.copy(localHeader, 30);

    const cdRecord = Buffer.alloc(46 + nameBytes.length);
    cdRecord.writeUInt32LE(0x02014b50, 0);
    cdRecord.writeUInt16LE(20, 4);
    cdRecord.writeUInt16LE(20, 6);
    cdRecord.writeUInt16LE(0, 8);
    cdRecord.writeUInt16LE(0, 10);
    cdRecord.writeUInt16LE(0, 12);
    cdRecord.writeUInt16LE(0, 14);
    cdRecord.writeUInt32LE(crc, 16);
    cdRecord.writeUInt32LE(entry.data.length, 20);
    cdRecord.writeUInt32LE(entry.data.length, 24);
    cdRecord.writeUInt16LE(nameBytes.length, 28);
    cdRecord.writeUInt16LE(0, 30);
    cdRecord.writeUInt16LE(0, 32);
    cdRecord.writeUInt16LE(0, 34);
    cdRecord.writeUInt16LE(0, 36);
    cdRecord.writeUInt32LE(0, 38);
    cdRecord.writeUInt32LE(offset, 42);
    nameBytes.copy(cdRecord, 46);

    parts.push(localHeader, entry.data);
    centralDir.push(cdRecord);
    offset += localHeader.length + entry.data.length;
  }

  const cdBuf = Buffer.concat(centralDir);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const temporary = `${dest}.tmp`;
  await fsp.writeFile(temporary, Buffer.concat([...parts, cdBuf, eocd]));
  await fsp.rm(dest, { force: true });
  await fsp.rename(temporary, dest);
}

/** Simple CRC-32 implementation (enough for ZIP) */
function crc32(buf: Buffer): number {
  const table = makeCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

let _crcTable: Uint32Array | null = null;
function makeCrcTable(): Uint32Array {
  if (_crcTable) return _crcTable;
  _crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    _crcTable[n] = c;
  }
  return _crcTable;
}

// ---------------------------------------------------------------------------
// Prepare target (APK / APKM / APKS / XAPK -> target.jar via dex2jar)
// ---------------------------------------------------------------------------

async function prepareTarget(root: string, cfg: ProjectConfig, apkPath: string): Promise<string> {
  output.appendLine(`Preparing target from: ${apkPath}`);

  const tmpDir = path.join(DEXLAB_CACHE, `target-${crypto.randomUUID()}`);
  await fsp.rm(tmpDir,  { recursive: true, force: true });
  await fsp.mkdir(tmpDir, { recursive: true });

  const ext = path.extname(apkPath).toLowerCase();

  let dexFiles: string[];

  if (['.apkm', '.apks', '.xapk'].includes(ext)) {
    // These are ZIP archives containing multiple APKs; extract inner APKs then their DEX files
    output.appendLine('Extracting split APK package...');
    const apkList = await extractZip(apkPath, tmpDir, n => n.endsWith('.apk'), false);
    output.appendLine(`  Found ${apkList.length} APK(s) in split package.`);

    const dexTmp = path.join(root, 'libs', 'dex-target');
    await fsp.mkdir(dexTmp, { recursive: true });

    for (const apk of apkList) {
      await extractZip(apk, dexTmp, n => n.endsWith('.dex'), true);
    }
    dexFiles = await collectFilesRecursive(dexTmp, '.dex');
  } else {
    // Plain APK
    output.appendLine('Extracting DEX files from APK...');
    const dexTmp = path.join(root, 'libs', 'dex-target');
    await fsp.mkdir(dexTmp, { recursive: true });
    await extractZip(apkPath, dexTmp, n => n.endsWith('.dex'), true);
    dexFiles = await collectFilesRecursive(dexTmp, '.dex');
  }

  if (!dexFiles.length) throw new Error('No .dex files found in the provided package.');
  output.appendLine(`Found ${dexFiles.length} DEX file(s). Converting to JAR via dex2jar...`);

  const dex2jarScript = await ensureDex2jar();
  const libsDir       = path.join(root, 'libs');
  await fsp.mkdir(libsDir, { recursive: true });

  const targetJar = path.join(libsDir, 'target.jar');
  await fsp.rm(targetJar, { force: true }).catch(() => undefined);

  // dex2jar accepts multiple dex files; merge them into a single output jar
  if (dexFiles.length === 1) {
    await runProcess(dex2jarScript, [dexFiles[0], '-o', targetJar, '--force'], root);
  } else {
    // Convert each DEX separately then merge via `jar`
    const partJars: string[] = [];
    for (let i = 0; i < dexFiles.length; i++) {
      const partJar = path.join(tmpDir, `part_${i}.jar`);
      await runProcess(dex2jarScript, [dexFiles[i], '-o', partJar, '--force'], root);
      if (await exists(partJar)) partJars.push(partJar);
    }

    if (!partJars.length) throw new Error('dex2jar produced no output.');

    if (partJars.length === 1) {
      await fsp.copyFile(partJars[0], targetJar);
    } else {
      // Merge: extract all part jars into a staging dir, then repack
      const mergeDir = path.join(tmpDir, 'merge');
      await fsp.mkdir(mergeDir, { recursive: true });

      for (const partJar of partJars) {
        await extractZip(partJar, mergeDir, n => !n.startsWith('META-INF/'), false);
      }

      const jar = resolveJavaBin(cfg, 'jar');
      await runProcess(jar, ['cf', targetJar, '-C', mergeDir, '.'], root);
    }
  }

  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);

  output.appendLine(`target.jar written to: ${targetJar}`);
  return targetJar;
}

// ---------------------------------------------------------------------------
// ADB helpers
// ---------------------------------------------------------------------------

function resolveRemoteDeployPath(cfg: ProjectConfig): string {
  const configured = cfg.deployPath.trim() || DEFAULT_DEPLOY_PATH;
  let normalized = configured.replace(/\\/g, '/').replace(/\/+$/, '');

  // Older project configs pointed to files/DEXLab/. Bundles now go directly
  // into Android's app-specific files/ directory, which already exists.
  if (normalized.endsWith('/DEXLab')) {
    normalized = normalized.slice(0, -'/DEXLab'.length);
  }

  return `${normalized}/`;
}

async function adbPushToDirectory(
  root: string,
  cfg: ProjectConfig,
  localPath: string,
  remoteDirectory: string,
  remoteFileName?: string,
): Promise<string> {
  const adb = await resolveAdb(root, cfg);
  const remoteDir = remoteDirectory.endsWith('/') ? remoteDirectory : `${remoteDirectory}/`;
  const remoteFile = path.posix.join(remoteDir, remoteFileName || path.basename(localPath));

  await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-d', remoteDir), root);
  await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-w', remoteDir), root);
  await runProcess(adb, adbArgs(cfg, 'push', localPath, remoteFile), root);

  await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-f', remoteFile), root);
  output.appendLine(`Pushed to device: ${remoteFile}`);
  return remoteFile;
}

async function adbPush(root: string, cfg: ProjectConfig, localPath: string): Promise<void> {
  // Use the app-owned files/ directory directly. Do not create a child folder
  // with `adb shell mkdir`: that child would be owned by UID 2000 (shell).
  await adbPushToDirectory(root, cfg, localPath, resolveRemoteDeployPath(cfg));
}

function appProcessFilePrefix(root: string, cfg: ProjectConfig): string {
  const projectName = ((cfg.namePOC || cfg.pkg).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'payload').slice(0, 32);
  const workspaceId = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 8);
  return `dexlab_${projectName}_${workspaceId}_`;
}

async function collectAppProcessDexFiles(root: string): Promise<string[]> {
  const payloadDexDir = path.join(root, 'build', 'dex');
  const targetDexDir = path.join(root, 'libs', 'dex-target');
  const payloadDexFiles = (await collectFilesRecursive(payloadDexDir, '.dex')).sort(dexSourceSort);
  if (!payloadDexFiles.length) {
    throw new Error(`No payload DEX files found in ${payloadDexDir}. Run Build first.`);
  }
  const targetDexFiles = (await collectFilesRecursive(targetDexDir, '.dex')).sort(dexSourceSort);
  return [...payloadDexFiles, ...targetDexFiles];
}

function getAppProcessRemoteFiles(root: string, cfg: ProjectConfig, localFiles: string[]): Array<{ localPath: string; remotePath: string }> {
  const prefix = appProcessFilePrefix(root, cfg);
  return localFiles.map((localPath, index) => ({
    localPath,
    remotePath: path.posix.join(
      APP_PROCESS_DEPLOY_PATH,
      `${prefix}${String(index + 1).padStart(2, '0')}_${path.basename(localPath)}`,
    ),
  }));
}

async function deployAppProcessPayload(root: string, cfg: ProjectConfig): Promise<string[]> {
  const localFiles = await collectAppProcessDexFiles(root);
  const remoteFiles = getAppProcessRemoteFiles(root, cfg, localFiles);
  const adb = await resolveAdb(root, cfg);
  const stalePattern = `${APP_PROCESS_DEPLOY_PATH}${appProcessFilePrefix(root, cfg)}*.dex`;

  await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-d', APP_PROCESS_DEPLOY_PATH), root);
  await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-w', APP_PROCESS_DEPLOY_PATH), root);
  await runProcess(adb, adbArgs(cfg, 'shell', 'rm', '-f', stalePattern), root);

  for (const item of remoteFiles) {
    const pushedPath = await adbPushToDirectory(
      root, cfg, item.localPath, APP_PROCESS_DEPLOY_PATH, path.posix.basename(item.remotePath),
    );
    if (pushedPath !== item.remotePath) {
      throw new Error(`Unexpected remote DEX path: ${pushedPath} (expected ${item.remotePath})`);
    }
  }

  output.appendLine(`app_process DEX files deployed: ${remoteFiles.length}`);
  return remoteFiles.map(item => item.remotePath);
}

async function runAppProcessPayload(root: string, cfg: ProjectConfig): Promise<void> {
  const localFiles = await collectAppProcessDexFiles(root);
  const remoteFiles = getAppProcessRemoteFiles(root, cfg, localFiles);
  const adb = await resolveAdb(root, cfg);
  const classPath = remoteFiles.map(item => item.remotePath).join(':');

  for (const item of remoteFiles) {
    await runProcess(adb, adbArgs(cfg, 'shell', 'test', '-f', item.remotePath), root);
  }

  output.appendLine(`Starting ${APP_PROCESS_ENTRY_CLASS} through app_process`);
  output.appendLine(`CLASSPATH=${classPath}`);
  await runProcess(adb, adbArgs(
    cfg,
    'shell',
    `CLASSPATH=${classPath}`,
    'app_process',
    '/system/bin',
    APP_PROCESS_ENTRY_CLASS,
  ), root);
}

async function cleanRemotePayloads(root: string, cfg: ProjectConfig): Promise<void> {
  const adb = await resolveAdb(root, cfg);
  const dexRunnerPath = resolveRemoteDeployPath(cfg);
  const errors: string[] = [];

  // Only remove DEXLab-managed app_process files, not unrelated files in /data/local/tmp.
  try {
    await runProcess(adb, adbArgs(cfg, 'shell', 'rm', '-f', `${APP_PROCESS_DEPLOY_PATH}dexlab_*.dex`), root);
    output.appendLine('Cleaned DEXLab app_process files from /data/local/tmp/.');
  } catch (error) {
    errors.push(`/data/local/tmp: ${error instanceof Error ? error.message : String(error)}`);
  }

  // DexRunner's files directory contains the deployed bundle and its active copy.
  try {
    await runProcess(adb, adbArgs(cfg, 'shell', 'rm', '-f', `${dexRunnerPath}*.dex`, `${dexRunnerPath}*.dexs`), root);
    output.appendLine(`Cleaned DEX/.dexs files from ${dexRunnerPath}`);
  } catch (error) {
    errors.push(`${dexRunnerPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (errors.length) throw new Error(`Remote cleanup was incomplete: ${errors.join('; ')}`);
}

async function adbBroadcast(
  root: string,
  cfg: ProjectConfig,
  action: string,
  extras: Record<string, string>,
): Promise<void> {
  const adb  = await resolveAdb(root, cfg);
  const args: string[] = ['shell', 'am', 'broadcast', '-a', action, '-n',
    `${DEXRUNNER_PKG}/.DEXLabReceiver`];

  for (const [key, value] of Object.entries(extras)) {
    args.push('--es', key, value);
  }

  await runProcess(adb, adbArgs(cfg, ...args), root);
}

// ---------------------------------------------------------------------------
// GitHub release helper: find latest DexRunner APK download URL
// ---------------------------------------------------------------------------

async function fetchLatestDexRunnerApkUrl(): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      DEXRUNNER_RELEASE_API,
      { headers: { 'User-Agent': 'DEXLab-VSCode', 'Accept': 'application/vnd.github+json' } },
      (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            const asset = (json.assets as any[]).find((a: any) =>
              typeof a.name === 'string' && a.name.endsWith('.apk'));
            if (!asset) {
              reject(new Error('No APK asset found in the latest DexRunner release.'));
            } else {
              resolve(asset.browser_download_url as string);
            }
          } catch (e) {
            reject(new Error(`Failed to parse GitHub API response: ${e}`));
          }
        });
      },
    );
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// High-level command implementations
// ---------------------------------------------------------------------------

async function buildCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await buildProject(ctx.root, ctx.config);
    vscode.window.showInformationMessage('DEXLab: build finished successfully.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function cleanCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await cleanBuild(ctx.root);
    output.appendLine('Local build directory cleaned.');
    await cleanRemotePayloads(ctx.root, ctx.config);
    vscode.window.showInformationMessage('DEXLab: build directory and deployed DEX payloads cleaned.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function disassembleCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await disassembleDexFiles(ctx.root, ctx.config);
    vscode.window.showInformationMessage('DEXLab: dex disassembly finished.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function prepareTargetCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);

    let apkPath = ctx.config.targetApk.trim();

    if (!apkPath) {
      const chosen = await vscode.window.showOpenDialog({
        canSelectFolders: false,
        canSelectFiles:   true,
        canSelectMany:    false,
        filters:          { 'APK packages': ['apk', 'apkm', 'apks', 'xapk'] },
        openLabel:        'Select target APK / APKM / APKS / XAPK',
      });
      if (!chosen || !chosen.length) return;
      apkPath = chosen[0].fsPath;
    }

    if (!(await exists(apkPath))) throw new Error(`Target package not found: ${apkPath}`);

    await prepareTarget(ctx.root, ctx.config, apkPath);
    vscode.window.showInformationMessage('DEXLab: target.jar ready in libs/.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function bundleCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx        = await resolveProjectContext(uri);
    const bundlePath = await packDexsBundle(ctx.root, ctx.config);
    vscode.window.showInformationMessage(`DEXLab: bundle created -> ${path.basename(bundlePath)}`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function deployCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    const bundlePath = path.join(ctx.root, 'build', `${ctx.config.pkg}.dexs`);
    if (!(await exists(bundlePath))) throw new Error(`Bundle not found: ${bundlePath}. Run "DEXLab: Bundle" first.`);

    await adbPush(ctx.root, ctx.config, bundlePath);
    // DexRunner resolves the expected bundle path itself; no extras are required.
    await adbBroadcast(ctx.root, ctx.config, BROADCAST_ACTION_LOAD, {});
    vscode.window.showInformationMessage('DEXLab: bundle deployed. Open DexRunner to approve a new signer or unsigned bundle.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function runOnDeviceCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await adbBroadcast(ctx.root, ctx.config, BROADCAST_ACTION_RUN, {
      entry_class: ctx.config.entryClass,
      entry_method: ctx.config.entryMethod,
    });
    vscode.window.showInformationMessage('DEXLab: run broadcast sent. A new signer must be approved in DexRunner first.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function buildAndRunCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await buildProject(ctx.root, ctx.config);
    const bundlePath = await packDexsBundle(ctx.root, ctx.config);
    await adbPush(ctx.root, ctx.config, bundlePath);

    await adbBroadcast(ctx.root, ctx.config, BROADCAST_ACTION_LOAD, {});
    await adbBroadcast(ctx.root, ctx.config, BROADCAST_ACTION_RUN, {
      entry_class: ctx.config.entryClass,
      entry_method: ctx.config.entryMethod,
    });

    vscode.window.showInformationMessage(
      ctx.config.signBundles
        ? 'DEXLab: bundle deployed. If this is a new signer, verify it in DexRunner before running.'
        : 'DEXLab: unsigned bundle deployed. Approve this bundle in DexRunner before running.',
    );
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function buildAndRunAppProcessCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await buildProject(ctx.root, ctx.config);
    const remoteFiles = await deployAppProcessPayload(ctx.root, ctx.config);
    await runAppProcessPayload(ctx.root, ctx.config);
    vscode.window.showInformationMessage(
      `DEXLab: built, deployed ${remoteFiles.length} DEX file(s), and ran ${APP_PROCESS_ENTRY_CLASS}.`,
    );
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function deployAppProcessCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    const remoteFiles = await deployAppProcessPayload(ctx.root, ctx.config);
    vscode.window.showInformationMessage(`DEXLab: deployed ${remoteFiles.length} DEX file(s) to /data/local/tmp/.`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function runAppProcessCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    await runAppProcessPayload(ctx.root, ctx.config);
    vscode.window.showInformationMessage('DEXLab: app_process payload finished.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function deployAndRunAppProcessCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);
    const remoteFiles = await deployAppProcessPayload(ctx.root, ctx.config);
    await runAppProcessPayload(ctx.root, ctx.config);
    vscode.window.showInformationMessage(`DEXLab: deployed ${remoteFiles.length} DEX file(s) and ran ${APP_PROCESS_ENTRY_CLASS}.`);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function installDexRunnerCommand(uri?: vscode.Uri) {
  try {
    ensureOutputVisible();
    const ctx = await resolveProjectContext(uri);

    output.appendLine('Fetching latest DexRunner release from GitHub...');
    const apkUrl = await fetchLatestDexRunnerApkUrl();
    output.appendLine(`Download URL: ${apkUrl}`);

    await fsp.mkdir(DEXLAB_CACHE, { recursive: true });
    const tmpApk = path.join(DEXLAB_CACHE, 'dexrunner-latest.apk');
    await fsp.rm(tmpApk, { force: true });
    await downloadFile(apkUrl, tmpApk);
    output.appendLine(`Downloaded: ${tmpApk}`);

    const adb = await resolveAdb(ctx.root, ctx.config);
    output.appendLine('Installing DexRunner on device...');
    await runProcess(adb, adbArgs(ctx.config, 'install', '-r', '-d', tmpApk), ctx.root);

    await fsp.rm(tmpApk, { force: true }).catch(() => undefined);
    vscode.window.showInformationMessage('DEXLab: DexRunner installed/updated. No signing secret is sent to the device.');
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Template workspace creation
// ---------------------------------------------------------------------------

async function createTemplateWorkspace() {
  await createTemplate(null);
}

async function createTemplateByTargetWorkspace() {
  // Ask for target APK first so we can populate targetApk in config
  const chosen = await vscode.window.showOpenDialog({
    canSelectFolders: false,
    canSelectFiles:   true,
    canSelectMany:    false,
    filters:          { 'APK packages': ['apk', 'apkm', 'apks', 'xapk'] },
    openLabel:        'Select target APK / APKM / APKS / XAPK',
  });

  if (!chosen || !chosen.length) return;
  await createTemplate(chosen[0].fsPath);
}

async function createTemplate(targetApkPath: string | null) {
  try {
    const folderName = await vscode.window.showInputBox({
      title:          'DEXLab: Create template workspace',
      prompt:         'Workspace folder name',
      value:          'DEXLabTemplate',
      ignoreFocusOut: true,
    });
    if (!folderName) return;

    const parent = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles:   false,
      canSelectMany:    false,
      openLabel:        'Choose parent folder',
    });
    if (!parent || !parent.length) return;

    const root = path.join(parent[0].fsPath, folderName);
    if (await exists(root)) throw new Error(`Folder already exists: ${root}`);

    await Promise.all([
      fsp.mkdir(path.join(root, 'src', 'java', 'payload'), { recursive: true }),
      fsp.mkdir(path.join(root, 'libs'),                   { recursive: true }),
      fsp.mkdir(path.join(root, '.vscode'),                { recursive: true }),
    ]);


    const config: ProjectConfig = {
      pkg:              'payload',
      sourceRoot:       'src/java',
      javaVersion:      '21',
      androidSdkVersion:'auto',
      buildToolsVersion:'auto',
      androidSdkRoot:   '',
      javaHome:         '',
      targetApk:        targetApkPath ?? '',
      deployPath:       DEFAULT_DEPLOY_PATH,
      adbSerial:        '',
      namePOC:          folderName,
      authorPOC:        getSystemUsername(),
      entryClass:       'payload.Payload',
      entryMethod:      'run',
      signBundles:      true,
    };

    const payloadAppProcessJava = `package payload;

public final class PayloadAppProcess {
    private PayloadAppProcess() {}

    /**
     * Entrypoint for direct execution through Android app_process.
     * This runs as the shell process and does not receive an application Context.
     */
    public static void main(String[] args) {
        System.out.println("[DEXLab] PayloadAppProcess started");

        // Implement app_process payload logic here.
    }
}
`;

    const payloadJava = `package payload;

import android.content.Context;
import android.widget.Toast;

public class Payload {
    /**
     * Entrypoint for your DEX payload.
     * @param ctx Android Context
     */
    public static void run(Context ctx) {
        Toast.makeText(ctx, "Hello From Dex", Toast.LENGTH_LONG).show();

        /**
         * All output from System.out / System.err is captured by DexRunner's
         * Once the payload has executed, open the View Log (in DexRunner) and you will see the entries highlighted in purple.
        */
        System.out.println("Info From Dex");
        System.err.println("Error From Dex");
    }
}
`;

    const gitignore = `build/
*.dex
*.class
*.jar
*.dexs
.DS_Store
Thumbs.db
`;

    let sdkJar = '${env:ANDROID_HOME}/platforms/android-*/android.jar';
    try {
      sdkJar = await resolveAndroidJar(root, config);
    } catch {
      // Java language support can still resolve the SDK once Android Studio is configured.
    }
    const settings = JSON.stringify({
      'java.project.referencedLibraries': [
        sdkJar,
        '${workspaceFolder}/libs/*.jar',
      ],
    }, null, 4);

    const readme = [
      `# ${folderName}`,
      '',
      'DEXLab workspace for building and deploying Android DEX payloads.',
      '',
      '## Structure',
      '- `dexlab.config.json` — project configuration',
      '- `src/java/payload/Payload.java` — DexRunner entry point (`run(Context)`)',
      '- `src/java/payload/PayloadAppProcess.java` — direct `app_process` entry point (`main(String[])`)',
      '- `libs/` — optional JAR dependencies, target JAR and target DEX files',
      '- `build/dex/` — generated payload DEX files',
      '- `build/payload.dexs` — packaged DexRunner bundle',
      '- `~/.dexlab/` — shared signing profile, managed tools and cache',
      '',
      '## Commands',
      '### Quick actions',
      '| Command | Action |',
      '|---------|--------|',
      '| Build and Run on Device | Build, bundle, deploy and request execution through DexRunner |',
      '| Build and Run on Device (app_process) | Build, deploy DEX files to `/data/local/tmp/` and run `payload.PayloadAppProcess` |',
      '',
      '### Build and analysis',
      '| Command | Action |',
      '|---------|--------|',
      '| Build | Compile Java -> JAR -> DEX |',
      '| Bundle (.dexs) | Pack payload and target DEX files into a v2 `.dexs` bundle |',
      '| Clean | Remove `build/` and DEXLab payload files from configured device locations |',
      '| Disassemble DEX (baksmali) | Disassemble DEX files under `build/dex/` |',
      '| Prepare Target | Extract target DEX files and create `libs/target.jar` |',
      '',
      '### DexRunner',
      '| Command | Action |',
      '|---------|--------|',
      '| Deploy to Device | ADB push the `.dexs` bundle and send `LOAD_BUNDLE` |',
      '| Run on Device | Send `RUN_BUNDLE` for the currently loaded bundle |',
      '| Install / Update DexRunner | Download and install the latest DexRunner APK |',
      '',
      '### Direct app_process',
      '| Command | Action |',
      '|---------|--------|',
      '| Deploy to /data/local/tmp | Push the current payload and target DEX files (run Build first) |',
      '| Run via app_process | Run previously deployed DEX files |',
      '| Deploy and Run via app_process | Push DEX files and execute them |',
      '',
      '## Execution modes',
      '`Payload.java` is invoked by DexRunner and can receive an Android `Context`. `PayloadAppProcess.java` is invoked through `app_process` and runs as the ADB shell user without an application `Context` or DexRunner bundle verification.',
      '',
      '## Bundle v2',
      'Signed archives contain `config.json`, raw 32-byte `signature.bin`, and `classes.dex`, `classes2.dex`, … .',
      'The manifest contains signer parameters and SHA-256/size metadata for every DEX. HMAC-SHA256 covers the exact UTF-8 bytes of `config.json`.',
      '',
      'The first signed build asks you to create a signing passphrase. Profile parameters are stored under `~/.dexlab/signing/`; the passphrase is kept in VS Code SecretStorage.',
      'DexRunner asks for that passphrase when it first sees this signer and stores a protected verification key on the device.',
      '',
      'Set `signBundles` to `false` in `dexlab.config.json` to create an unsigned bundle. DexRunner will ask for explicit approval of each unsigned bundle.',
      '',
      '## Managed tools',
      'DEXLab checks the latest Baksmali and dex2jar GitHub releases on startup and keeps the current versions under `~/.dexlab/tools/`. Older versions are removed after a successful update; the last verified local copy is used if GitHub is unavailable.',
      '',
      '## Android SDK',
      'By default DEXLab discovers the newest installed stable Android platform and Build Tools. Set `androidSdkRoot`, `androidSdkVersion`, or `buildToolsVersion` to pin them.',
      '',
    ].join('\n');

    await writeJsonFile(path.join(root, CONFIG_FILE), config);
    await fsp.writeFile(path.join(root, '.vscode', 'settings.json'), settings, 'utf8');
    await fsp.writeFile(path.join(root, 'src', 'java', 'payload', 'Payload.java'), payloadJava, 'utf8');
    await fsp.writeFile(path.join(root, 'src', 'java', 'payload', 'PayloadAppProcess.java'), payloadAppProcessJava, 'utf8');
    await fsp.writeFile(path.join(root, '.gitignore'), gitignore, 'utf8');
    await fsp.writeFile(path.join(root, 'README.md'), readme, 'utf8');

    // If a target APK was provided, prepare it immediately
    if (targetApkPath) {
      ensureOutputVisible();
      output.appendLine('Preparing target JAR from provided APK...');
      try {
        await prepareTarget(root, config, targetApkPath);
        vscode.window.showInformationMessage('DEXLab: target.jar ready in libs/.');
      } catch (err) {
        showError(`Workspace created but target preparation failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    const openNow = await vscode.window.showQuickPick(['Open now', 'Later'], {
      title:          'DEXLab: Open the new workspace?',
      ignoreFocusOut: true,
    });

    if (openNow === 'Open now') {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(root), false);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}