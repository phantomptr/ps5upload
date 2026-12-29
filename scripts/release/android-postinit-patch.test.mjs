// Runs android-postinit-patch.sh on a stand-in for `tauri android init`'s project and checks
// what it writes into MainActivity.kt. Building the result needs the Android SDK (CI's Android
// job does that); this only checks the patch itself.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { NATIVE_COMPRESSED } from "./android-gradle-checksums.mjs";

// The patch is a bash script run by the Android build on Linux; on Windows, CI's `bash` is not
// one that runs it, so these tests are skipped there, like the other repo script tests that need
// Unix tools.
const test =
  process.platform === "win32" ? (name, fn) => nodeTest(name, { skip: "needs a POSIX shell" }, fn) : nodeTest;

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");

const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:usesCleartextTraffic="\${usesCleartextTraffic}">
        <activity
            android:launchMode="singleTask"
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
        <provider
          android:name="androidx.core.content.FileProvider"
          android:authorities="\${applicationId}.fileprovider"
          android:exported="false"
          android:grantUriPermissions="true">
        </provider>
    </application>
</manifest>
`;

const FILE_PATHS = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
  <external-path name="my_images" path="." />
  <cache-path name="my_cache_images" path="." />
</paths>
`;

const ACTIVITY = `package com.phantomptr.ps5upload

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`;

/** A throwaway project; returns [root, MainActivity.kt path, cleanup]. */
function project() {
  const root = mkdtempSync(join(tmpdir(), "ps5u-postinit-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "scripts/release"), { recursive: true });
  cpSync(join(here, "android-postinit-patch.sh"), join(root, "scripts/release/android-postinit-patch.sh"));
  cpSync(join(repo, "client/src-tauri/icons/android"), join(root, "client/src-tauri/icons/android"), {
    recursive: true,
  });
  const main = join(root, "client/src-tauri/gen/android/app/src/main");
  const pkg = join(main, "java/com/phantomptr/ps5upload");
  mkdirSync(pkg, { recursive: true });
  mkdirSync(join(main, "res/xml"), { recursive: true });
  writeFileSync(join(main, "AndroidManifest.xml"), MANIFEST);
  writeFileSync(join(main, "res/xml/file_paths.xml"), FILE_PATHS);
  writeFileSync(join(pkg, "MainActivity.kt"), ACTIVITY);
  return [root, join(pkg, "MainActivity.kt"), () => rmSync(root, { recursive: true, force: true })];
}

function patch(root) {
  execFileSync("bash", ["scripts/release/android-postinit-patch.sh"], {
    cwd: root,
    stdio: "pipe",
  });
}

const count = (s, needle) => s.split(needle).length - 1;

test("stops when the FileProvider that Captures shares through is not there", () => {
  const [root, , cleanup] = project();
  try {
    writeFileSync(
      join(root, "client/src-tauri/gen/android/app/src/main/res/xml/file_paths.xml"),
      FILE_PATHS.replace("my_cache_images", "other"),
    );
    assert.throws(() => patch(root), /FileProvider/);
  } finally {
    cleanup();
  }
});

test("a project the Gradle checksums can't be used for is still built, with a warning", () => {
  const [root, , cleanup] = project();
  try {
    // No Gradle files at all in the stand-in, so the script fails.
    cpSync(join(here, "android-gradle-checksums.mjs"), join(root, "scripts/release/android-gradle-checksums.mjs"));
    const out = execFileSync("bash", ["scripts/release/android-postinit-patch.sh"], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
    assert.match(out, /::warning::Gradle's packages are not checked by SHA-256/);
    assert.match(out, /android post-init patches applied/);
  } finally {
    cleanup();
  }
});

test("a PlayStation controller's touchpad goes to the page as the touchpad (#1095)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    const kt = readFileSync(activity, "utf8");
    // Its press and fingers, from every path Android delivers them on, before the WebView.
    assert.equal(count(kt, "if (padTouchEvent(event)) return true"), 2, "touch and generic motion");
    assert.match(kt, /webView\.setOnCapturedPointerListener \{ _, event -> mouseEvent\(event\) \|\| touchpadMouse\(event\) \|\| padTouchEvent\(event\) \}/);
    assert.match(kt, /device\.vendorId != sonyVendor/);
    assert.match(kt, /private val sonyVendor = 0x054c/);
    for (const src of ["SOURCE_TOUCHPAD", "SOURCE_MOUSE", "SOURCE_MOUSE_RELATIVE", "SOURCE_TOUCH_NAVIGATION"]) {
      assert.ok(kt.includes(`android.view.InputDevice.${src})`), src);
    }
    assert.ok(kt.includes('padTouchJs("{click:$down}")'));
    assert.ok(kt.includes('padTouchJs("{fingers:$fingers}")'));
    assert.ok(kt.includes("window.__ps5uPadTouch&&window.__ps5uPadTouch($body)"));
    assert.match(kt, /if \(n == 2\) break/, "two fingers at most");
    // The pointer is held only on Android 8+, and given back.
    assert.match(kt, /if \(android\.os\.Build\.VERSION\.SDK_INT < 26\) return\n\s+val w = padWebView/);
    assert.ok(kt.includes("w.requestPointerCapture()"));
    assert.ok(kt.includes("w.releasePointerCapture()"));
    assert.equal(count(kt, "override fun onWindowFocusChanged("), 1);
    assert.equal(count(kt, "override fun dispatchTouchEvent("), 1);
    assert.equal(count(kt, "override fun dispatchGenericMotionEvent("), 1);
    assert.ok(!kt.includes("padTouchClick"), "the old click-only path is gone");
  } finally {
    done();
  }
});

test("a DualSense on a kernel's generic driver is read by its own button numbers (#1269)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    const kt = readFileSync(activity, "utf8");
    assert.ok(kt.includes("val buttons = FloatArray(18)"), "room for the touchpad click");
    assert.ok(kt.includes("if (event.scanCode == 0x132 || event.scanCode == 0x135) sonyPad.genericKeys = true"));
    assert.ok(kt.includes("if (sonyPad.genericKeys) i = genericDualSenseIndex(event.scanCode)"));
    for (const [scan, idx] of [["0x130", 2], ["0x131", 0], ["0x132", 1], ["0x135", 5], ["0x13c", 16], ["0x13d", 17]]) {
      assert.ok(kt.includes(`    ${scan} -> ${idx}\n`), `${scan} -> ${idx}`);
    }
    assert.ok(kt.includes("pad.axes[2] = lt * 2f - 1f"), "right stick from the trigger axes");
    assert.ok(kt.includes("pad.buttons[6] = (z + 1f) / 2f"), "L2 from Z");
    assert.ok(kt.includes(",fixed:${pad.fixed}})"), "the page is told to use this reading");
  } finally {
    done();
  }
});

test("a real mouse goes to the page while it is the PS5's touchpad (#1200)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    const kt = readFileSync(activity, "utf8");
    assert.ok(kt.includes('}, "PS5UploadMouse")'));
    assert.ok(kt.includes("window.__ps5uMouse&&window.__ps5uMouse($body)"));
    assert.ok(kt.includes("if (mouseCaptureWanted() || padCaptureWanted()) {"));
    // A keyboard cover's touchpad is held and read as a mouse too (#1320).
    assert.ok(kt.includes("private fun touchpadMouse(event: android.view.MotionEvent): Boolean {"));
    assert.ok(!kt.includes("hasSource(d.sources, android.view.InputDevice.SOURCE_TOUCHPAD)) return false"));
    assert.match(kt, /if \(d\.isVirtual \|\| d\.vendorId == sonyVendor\) continue/, "a controller's touchpad is not a mouse");
    assert.match(kt, /if \(!mouseActive \|\| !hasSource\(event\.source, android\.view\.InputDevice\.SOURCE_MOUSE_RELATIVE\)\) return false/);
    assert.match(kt, /for \(i in 0 until event\.historySize\)/, "every move in a batch counts");
  } finally {
    done();
  }
});

test("patching twice changes nothing, and an older patch starts again from the template", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    const once = readFileSync(activity, "utf8");
    patch(root);
    assert.equal(readFileSync(activity, "utf8"), once);
    // What an older script left (an older revision, the old click-only touchpad).
    writeFileSync(
      activity,
      once.replace(/ps5upload-patch-rev: \d+/, "ps5upload-patch-rev: 4").replace("padTouchEvent", "padTouchClick"),
    );
    patch(root);
    assert.equal(readFileSync(activity, "utf8"), once);
  } finally {
    done();
  }
});

test("the native code is compressed in the APK, by the very lines the checksums know, once", () => {
  const [root, , done] = project();
  try {
    const file = join(root, "client/src-tauri/gen/android/app/build.gradle.kts");
    writeFileSync(file, "android {\n}\n");
    patch(root);
    patch(root);
    assert.equal(readFileSync(file, "utf8"), `android {\n}\n${NATIVE_COMPRESSED}`);
  } finally {
    done();
  }
});

test("the manifest asks for the microphone (room voice), once, however often it is patched", () => {
  const [root, , done] = project();
  try {
    patch(root);
    patch(root);
    const manifest = readFileSync(join(root, "client/src-tauri/gen/android/app/src/main/AndroidManifest.xml"), "utf8");
    for (const p of ["android.permission.RECORD_AUDIO", "android.permission.MODIFY_AUDIO_SETTINGS"]) {
      assert.equal(count(manifest, `<uses-permission android:name="${p}"`), 1, p);
    }
  } finally {
    done();
  }
});
