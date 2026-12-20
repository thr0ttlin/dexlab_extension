<h1 align="center">
    <img src="https://raw.githubusercontent.com/thr0ttlin/dexlab_extension/main/resources/icon.png" height="100px" width="100px"><br>
    DEXLab
</h1>

DEXLab is a Visual Studio Code extension for building Java-based Android payloads into DEX files, packaging them as `.dexs` bundles for [DexRunner](https://github.com/thr0ttlin/dexrunner), or deploying them directly for execution through Android's `app_process`.

It is designed for rapid proof-of-concept development, Android IPC experiments, and authorized Android security research.

## Features

- Create a ready-to-use payload workspace, optionally from an APK/APKM/APKS/XAPK target.
- Compile Java sources to `.class`, JAR and DEX using the locally installed JDK and Android SDK.
- Package signed or unsigned `.dexs` v2 bundles.
- Record the size and SHA-256 digest of every DEX file in the bundle manifest.
- Keep one shared signing profile; the passphrase is stored in VS Code SecretStorage, not in project configuration.
- Automatically check, install and update the latest stable Baksmali and dex2jar releases under `~/.dexlab/tools/`.
- Discover installed Android SDK platforms, Build Tools and ADB automatically, with optional version/path pinning.
- Deploy and run through DexRunner's ADB broadcast interface without sending signing secrets over ADB.
- Deploy raw DEX files to `/data/local/tmp/` and run `payload.PayloadAppProcess` through `app_process` without DexRunner.

## Create a workspace

Run one of these commands from the VS Code Command Palette:

- `DEXLab: Create Template Workspace`
- `DEXLab: Create Template Workspace from Target APK`

The generated project contains:

```text
workspace/
├── dexlab.config.json
├── src/java/payload/
│   ├── Payload.java              # DexRunner entry point
│   └── PayloadAppProcess.java   # app_process entry point
├── libs/
│   └── dex-target/               # DEX files extracted from the target package
├── .vscode/settings.json
└── build/                        # generated output
```

`Payload.java` is used by DexRunner and normally defines `public static void run(Context context)`. `PayloadAppProcess.java` is a separate entry point and defines `public static void main(String[] args)`. Both source files are compiled as part of the same Java build.

## Commands

Right-click `dexlab.config.json` in the VS Code Explorer and open the **DEXLab** submenu.

### Quick actions

| Command | Action |
|---|---|
| **Build and Run on Device** | Build Java, create a `.dexs` bundle, push it to DexRunner and send `LOAD_BUNDLE` / `RUN_BUNDLE` broadcasts. |
| **Build and Run on Device (app_process)** | Build Java, deploy the DEX files to `/data/local/tmp/` and run `payload.PayloadAppProcess` through `app_process`. |

A newly encountered signer must be approved in DexRunner before a signed bundle can run. Unsigned bundles require explicit approval for each load.

### Build and analysis

| Command | Action |
|---|---|
| **Build** | Compile Java -> JAR -> DEX. |
| **Bundle (.dexs)** | Package payload and target DEX files into a v2 `.dexs` archive. |
| **Clean** | Remove the local `build/` directory and DEXLab payload files from the configured device locations; see [Clean behavior](#clean-behavior). |
| **Disassemble DEX (baksmali)** | Disassemble DEX files from `build/dex/`. |
| **Prepare Target** | Extract DEX files from an APK-family package, keep them in `libs/dex-target/`, and produce `libs/target.jar` for Java compilation. |

### DexRunner device commands

| Command | Action |
|---|---|
| **Deploy to Device (adb push + LOAD)** | Push the `.dexs` bundle to DexRunner's app-specific files directory and request a load. |
| **Run on Device (broadcast)** | Request execution of the currently loaded bundle. Optional entry class/method overrides are taken from `dexlab.config.json`. |
| **Install / Update DexRunner on Device** | Download the APK from the latest DexRunner GitHub release and install/update it using ADB. |

### Direct `app_process` commands

| Command | Action |
|---|---|
| **Deploy to /data/local/tmp (app_process)** | Push the current build DEX files and any target DEX files to `/data/local/tmp/`. Run **Build** first. |
| **Run via app_process** | Run the previously deployed DEX files. The local build must still match the files deployed on the device. |
| **Deploy and Run via app_process** | Push the current build DEX files and run them immediately. |

The direct entry class is `payload.PayloadAppProcess`. The extension creates unique remote names for each workspace and includes DEX files from both `build/dex/` and `libs/dex-target/` in the `CLASSPATH`.

`app_process` runs under the ADB shell user, not as the DexRunner app. It does not provide an Android application `Context`, does not use DexRunner's bundle verification/trust workflow, and does not inherit the target application's UID or permissions. Put direct-execution logic in `PayloadAppProcess.main(String[])`; use the DexRunner entry point when the payload needs the app `Context` and DexRunner's managed execution/logging flow.

Example command shape (the actual remote filenames are generated per workspace):

```bash
adb shell "CLASSPATH=/data/local/tmp/<payload-dex>:/data/local/tmp/<target-dex> app_process /system/bin payload.PayloadAppProcess"
```

## Build and target preparation

The build pipeline is:

```text
src/java/**/*.java
       │
       ▼ javac (--release javaVersion)
   .class files
       │
       ▼ jar
   build/<pkg>.jar
       │
       ▼ d8 (Android Build Tools)
   build/dex/*.dex
```

Java compilation uses the selected `android.jar` and JAR files in `libs/` as its classpath. `Prepare Target` extracts DEX files from APK/APKM/APKS/XAPK packages and uses dex2jar to create `libs/target.jar`; raw target DEX files remain in `libs/dex-target/` so the extension can include them in a bundle or direct app_process classpath.

## DexRunner bundle v2

A `.dexs` bundle is a ZIP archive containing:

```text
payload.dexs
├── config.json
├── signature.bin       # omitted for unsigned bundles
├── classes.dex
├── classes2.dex
└── ...
```

`config.json` contains:

- `version`: `2`;
- `namePOC`, `authorPOC`;
- `entryFile`, `entryPoint`, `method`;
- `classes`, `dexCount`, `date`;
- `signer`: signer ID, KDF, salt and iteration count (signed bundles only);
- `files`: filename, uncompressed size and SHA-256 for each DEX.

For signed bundles, DEXLab derives a 32-byte key using PBKDF2-HMAC-SHA256 (600,000 iterations by default) and calculates HMAC-SHA256 over the exact UTF-8 bytes of `config.json`. The raw 32-byte result is stored as `signature.bin`. DexRunner validates the HMAC and every DEX size/hash before marking the bundle trusted.

The first signed build creates a signing profile with a random salt. Profile parameters and the local password verifier are stored in `~/.dexlab/signing/profile.json`; the passphrase itself is kept in VS Code SecretStorage. When DexRunner first sees the signer, it asks for the same passphrase and stores the approved verification key protected by Android Keystore. Do not use a weak passphrase because offline guessing is possible if an attacker obtains a signed bundle.

Set `"signBundles": false` in `dexlab.config.json` to create an unsigned bundle. DexRunner requires explicit approval for every unsigned bundle and does not remember that approval.

## User-wide data and managed tools

DEXLab stores shared extension data outside project workspaces:

```text
~/.dexlab/
├── manifest.json
├── signing/
│   └── profile.json
├── tools/
│   ├── baksmali/<current-version>/
│   └── dex2jar/<current-version>/
└── cache/
```

At extension activation, DEXLab checks the latest stable GitHub Releases for Baksmali and dex2jar. Missing tools are installed automatically; outdated tools are replaced. Installed files are checked against the local manifest and the GitHub asset SHA-256 digest when the release provides one. After a successful update, older versions of that tool are removed. If GitHub is unavailable, the last locally verified version is kept and used. Temporary download/extraction files are removed from the cache.

Baksmali and dex2jar URLs and versions are managed by the extension; they are not project configuration options. Older `baksmaliUrl` and `dex2jarUrl` keys are removed automatically from existing `dexlab.config.json` files when a project context is loaded.

## Clean behavior

`Clean` performs local and remote cleanup:

- removes the workspace `build/` directory;
- removes DEXLab-managed `dexlab_*.dex` files from `/data/local/tmp/`;
- removes `*.dex` and `*.dexs` files from the configured `deployPath`.

The remote app_process cleanup is limited to the `dexlab_*.dex` filename prefix. The configured DexRunner deployment directory cleanup removes all DEX and `.dexs` files in that directory, so use a dedicated directory for `deployPath` if it contains files that must be preserved. The command does not erase DexRunner's private internal copy at `files/bundles/active.dexs`; clear that bundle inside DexRunner.

## Project configuration

A generated `dexlab.config.json` looks like this:

```json
{
  "pkg": "payload",
  "sourceRoot": "src/java",
  "javaVersion": "21",
  "androidSdkVersion": "auto",
  "buildToolsVersion": "auto",
  "androidSdkRoot": "",
  "javaHome": "",
  "targetApk": "",
  "deployPath": "/sdcard/Android/data/com.thr0ttlin.dexrunner/files/",
  "adbSerial": "",
  "namePOC": "MyPOC",
  "authorPOC": "thr0ttlin",
  "entryClass": "payload.Payload",
  "entryMethod": "run",
  "signBundles": true
}
```

`adbSerial` can select one device when multiple devices are connected. An empty value uses the first connected device. `deployPath` is the remote DexRunner inbox directory; the default is the app-specific external files directory.

## Android SDK and Java discovery

SDK root lookup priority:

1. `androidSdkRoot` in `dexlab.config.json`;
2. `sdk.dir` in the workspace `local.properties`;
3. `ANDROID_HOME`;
4. `ANDROID_SDK_ROOT` (compatibility fallback);
5. the usual Android Studio SDK location for the host OS.

By default, DEXLab selects the newest installed stable Android platform containing `android.jar` and the newest Build Tools version containing `d8`. Set `androidSdkVersion` or `buildToolsVersion` to pin a specific installed version. `javaHome` can pin the JDK; otherwise DEXLab uses `JAVA_HOME` or the executable found on `PATH`.

## Requirements

- Visual Studio Code 1.85 or newer.
- JDK 21 for the default template configuration (or the JDK version selected by `javaVersion`), including `java`, `javac` and `jar`.
- Android SDK with an installed platform (`android.jar`), Build Tools (`d8`) and Platform Tools (`adb`).
- Internet access on first install and when checking/updating managed tools or downloading the latest DexRunner APK. A previously verified local Baksmali/dex2jar installation can be used if GitHub is temporarily unavailable.
- An Android device with ADB enabled for deployment and execution commands.

## Build the extension

```bash
npm install
npm run compile
npx @vscode/vsce package
```

Install a packaged VSIX:

```bash
code --install-extension dexlab-*.vsix
```

## Disclaimer

DEXLab builds and deploys executable code to Android devices. Use it only for security research and testing on devices and systems you own or are authorized to assess.
