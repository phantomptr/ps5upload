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
import { DEVICE_SHADERS } from "../../client/src/lib/pictureShaders.ts";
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
  mkdirSync(join(root, "client/src/lib"), { recursive: true });
  cpSync(join(repo, "client/src/lib/pictureShaders.ts"), join(root, "client/src/lib/pictureShaders.ts"));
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

// phantomptr/ps4upload#228: a white layer over the whole app once a controller had the focus.
test("Android lays no focus highlight over the page", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    patch(root);
    const kt = readFileSync(activity, "utf8");
    const line = "    if (android.os.Build.VERSION.SDK_INT >= 26) webView.defaultFocusHighlightEnabled = false\n";
    assert.equal(count(kt, line), 1);
    const create = kt.slice(kt.indexOf("override fun onWebViewCreate("));
    assert.ok(create.indexOf(line) > 0 && create.indexOf(line) < create.indexOf("\n  }\n"), "in onWebViewCreate");
  } finally {
    done();
  }
});

test("the device's own picture takes the short way, and OpenGL only with a picture tool on (#1435)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    const video = readFileSync(join(dirname(activity), "NativeVideo.kt"), "utf8");
    const gl = readFileSync(join(dirname(activity), "NativeVideoGl.kt"), "utf8");
    // Made in one place, for a stream that was opened with tools; an open without them has none.
    assert.equal(count(video, "NativeVideoGl(to"), 1);
    assert.match(video, /val plan = tooled \?: return decode\(to\)\s/);
    assert.match(video, /opened = true\s+tooled = next\s+next = null\s/);
    assert.ok(!/GLES|EGL|SurfaceTexture/.test(video));
    // The short way: the decoder gets the surface itself, and a picture is shown as it comes out.
    assert.match(video, /val to = surface \?: return\s+if \(codec != null\) return\s+val plan = tooled/);
    assert.match(video, /c\.releaseOutputBuffer\(index, true\)\s+if \(gl == null && shown\.size < MOST_WAITING\) shown\.add/);
    // The decoder goes before what it draws into.
    const release = video.slice(video.indexOf("private fun release()"));
    assert.ok(release.indexOf("c.release()") > 0 && release.indexOf("c.release()") < release.indexOf("gl?.release()"));
    // The OpenGL thread calls nothing of NativeVideo's, whose lock is held while it is waited for;
    // and every wait for it ends.
    assert.ok(!/NativeVideo[.(]/.test(gl));
    assert.ok(!/\.await\(\)|\.join\(\)/.test(gl));
    // The app's main thread starts it and ends it. It never waits for the start, and for the end
    // only when the surface is in use, well under the 5 s after which Android calls the app stuck.
    assert.equal(count(gl + video, ".await("), 1);
    assert.match(gl, /if \(wait && !done\.await\(MOST_WAIT_MS, TimeUnit\.MILLISECONDS\)\)/);
    assert.ok(Number(gl.match(/MOST_WAIT_MS = (\d+)L/)[1]) < 500);
    // The shaders are built before the surface is touched, and it is touched only if it is still there.
    const made = gl.slice(gl.indexOf("private fun make()"), gl.indexOf("private fun show()"));
    assert.ok(made.includes("NATIVE_VIDEO_SHADERS") && !/\bout\b/.test(made));
    assert.match(gl, /make\(\)\s+val mine = synchronized\(hold\) \{\s+held = !let\s+held\s+\}\s+if \(mine\) \{\s+show\(\)/);
    // Back on the decoder's thread everything is looked at again.
    assert.match(video, /synchronized\(lock\) \{ if \(g === gl && opened && surface === to && codec == null && g\.error == null\) decode\(g\.input\) \}/);
    // A tool changed before the surface is there is not lost, and nothing of it is left for a stream
    // that asked for none.
    assert.match(video, /      next = p\n      if \(opened && tooled != null && p != null\) \{[^}]*tooled = p\s+now\?\.plan = p\s+\}/);
    assert.match(video, /fun close\(\) \{\s+synchronized\(lock\) \{\s+opened = false\s+next = null\s/);
    // The shaders in the app are the page's, to the letter, and the page cannot send others.
    const shaders = readFileSync(join(dirname(activity), "NativeVideoShaders.kt"), "utf8");
    const written = Object.fromEntries([...shaders.matchAll(/^  "(\w+)" to """([\s\S]*?)""",$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(written, { ...DEVICE_SHADERS });
    for (const n of ["vs_video", "vs", "fs_colour", "fs_deband", "fs_rcas", "fs_copy"]) assert.ok(written[n], n);
    assert.match(video, /fun tools\(plan: String\) \{/);
    assert.equal(count(gl, "glShaderSource("), 1);
    assert.match(gl, /glShaderSource\(s, NATIVE_VIDEO_SHADERS\.getValue\(key\)\)/);
  } finally {
    done();
  }
});

// #1435: nobody on the project has every Android device, so a bug report asks the app itself.
test("a bug report can ask the app what controllers the device has, and the app tells nothing that names it (#1435)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    patch(root);
    const kt = readFileSync(activity, "utf8");
    // One bridge, with the three calls the page makes (client/src/lib/androidControllers.ts).
    assert.equal(count(kt, '}, "PS5UploadControllers")'), 1);
    for (const call of [
      "fun start() = ControllerInventory.start(applicationContext)",
      "fun state(): String = ControllerInventory.state()",
      "fun take(): String = ControllerInventory.take()",
    ]) {
      assert.equal(count(kt, `@android.webkit.JavascriptInterface\n      ${call}\n`), 1, call);
    }
    const inv = readFileSync(join(dirname(activity), "ControllerInventory.kt"), "utf8");
    assert.match(inv, /^package com\.phantomptr\.ps5upload\n/);
    // Read on a thread of its own, every part tried by itself, the answer capped.
    assert.ok(inv.includes('HandlerThread("ps5upload-controllers")'));
    assert.equal(count(inv, "part(mine, "), 7, "seven parts, each tried by itself");
    assert.match(inv, /private fun part\(mine: Int, name: String, read: \(\) -> Any\) \{[^}]+\}\n    val value = tryOrError\(read\)/);
    assert.match(inv, /if \(text\.length <= MOST_CHARS\) break/);
    // What Android added after its version 7 is asked only where it exists, by checks lint can follow.
    for (const [call, guard] of [
      ["d.isExternal", "if (Build.VERSION.SDK_INT >= 29) d.isExternal else null"],
      ["d.isEnabled", 'if (Build.VERSION.SDK_INT >= 27) o.put("enabled", d.isEnabled)'],
      ["v.id", 'if (Build.VERSION.SDK_INT >= 31) o.put("id", v.id)'],
      ["v.hasAmplitudeControl()", 'if (Build.VERSION.SDK_INT >= 26) o.put("amplitude_control", v.hasAmplitudeControl())'],
      ["v.getPrimitiveDurations(", "if (Build.VERSION.SDK_INT >= 31) v.getPrimitiveDurations(*ids) else null"],
      ["AudioManager.isHapticPlaybackSupported()", "if (Build.VERSION.SDK_INT >= 29) tryOr<Any>(JSONObject.NULL) { AudioManager.isHapticPlaybackSupported() }"],
    ]) {
      assert.equal(count(inv, call), 1, `${call} once`);
      assert.ok(inv.includes(guard), guard);
    }
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 30\) \{\n[^}]*areEffectsSupported/);
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 34\) \{\n\s+o\.put\("q_factor", num\(v\.qFactor\)\)\n\s+o\.put\("resonant_frequency_hz", num\(v\.resonantFrequency\)\)\n\s+\}/);
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 36\) \{\n\s+o\.put\("envelope_effects", v\.areEnvelopeEffectsSupported\(\)\)/);
    for (const since12 of ["d.vibratorManager", "d.lightsManager", "d.sensorManager"]) {
      const at = inv.indexOf(since12);
      const before = inv.slice(inv.lastIndexOf("private fun ", at), at);
      assert.ok(before.includes("if (Build.VERSION.SDK_INT < 31) return out"), `${since12} only from Android 12`);
    }
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 31\) \{\n\s+o\.put\("vibrators", tryOrError \{ deviceVibrators\(d\) \}\)\n\s+o\.put\("lights"[^\n]+\n\s+o\.put\("sensors"[^\n]+\n\s+o\.put\("battery_present", tryOr<Any>\(JSONObject\.NULL\) \{ d\.batteryState\.isPresent \}\)/);
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 31\) \{\n\s+val manager = ctx\.getSystemService\(Context\.VIBRATOR_MANAGER_SERVICE\)/);
    assert.match(inv, /if \(Build\.VERSION\.SDK_INT >= 31\) \{\n\s+o\.put\("soc_manufacturer"/);
    // A number JSON cannot hold (a vibrator with no resonant frequency says NaN) never ends the report.
    assert.ok(inv.includes("if (f.isNaN() || f.isInfinite()) JSONObject.NULL"));
    // Names people give their own things stay out; so does what a device calls its own.
    assert.ok(inv.includes("val named = pad || d.vendorId == SONY || d.isVirtual || external == false"));
    assert.ok(inv.includes('.put("product_name", if (wireless) JSONObject.NULL else text(d.productName))'));
    assert.ok(inv.includes('OWN_ID.replace(line, "\\$1=<removed>")'));
    assert.ok(inv.includes('.replace("KEY=", "KEYBITS=")'), "a key list the report's own cleaning would take for a secret");
    // An address some device puts in its own name goes too, also after an underscore.
    assert.ok(inv.includes('HARDWARE_ID.replace(it, "<mac>").take(MOST_TEXT)'));
    const mac = /HARDWARE_ID = Regex\("\(\?i\)(.+)"\)/.exec(inv);
    assert.equal("battery_a0:b1:c2:d3:e4:f5".replace(new RegExp(mac[1], "i"), "<mac>"), "battery_<mac>");
    assert.equal(new RegExp(mac[1], "i").test("0005:054C:0CE6.0001:rgb:indicator"), false);
    // Nothing in the manifest for it: only what any app may read.
    const manifest = readFileSync(join(root, "client/src-tauri/gen/android/app/src/main/AndroidManifest.xml"), "utf8");
    for (const p of ["BLUETOOTH", "BLUETOOTH_CONNECT", "BLUETOOTH_SCAN", "READ_PHONE_STATE", "GET_ACCOUNTS", "QUERY_ALL_PACKAGES", "BODY_SENSORS", "HIGH_SAMPLING_RATE_SENSORS", "ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION"]) {
      assert.ok(!manifest.includes(`android.permission.${p}"`), p);
    }
    assert.ok(!manifest.includes("usb.action.USB_DEVICE_ATTACHED"), "no USB device filter");
  } finally {
    done();
  }
});

test("the build stops when the inventory would read what names a device or a person (#1435)", () => {
  const [root, , done] = project();
  try {
    const script = join(root, "scripts/release/android-postinit-patch.sh");
    const original = readFileSync(script, "utf8");
    const line = '            .put("product", text(d.productName))\n';
    assert.equal(count(original, line), 1);
    for (const [added, named] of [
      ['            .put("number", text(d.serialNumber))\n', "serialNumber"],
      ['            .put("where", text(d.deviceName))\n', "deviceName"],
      ['            .put("id", android.provider.Settings.Secure.getString(null, "android_id"))\n', "Settings"],
      ['            .put("ok", manager.hasPermission(d))\n', "hasPermission"],
    ]) {
      writeFileSync(script, original.replace(line, line + added));
      assert.throws(() => patch(root), (e) => String(e.stderr).includes("may not read what names a device or a person") && String(e.stderr).includes(named), named);
    }
    writeFileSync(script, original);
    patch(root);
  } finally {
    done();
  }
});

// #1435: the app takes a DualSense on a cable from Android, so giving it back must be in every way out.
test("a DualSense on USB is asked for, opened for Rust alone and given back as the app leaves the front (#1435)", () => {
  const [root, activity, done] = project();
  try {
    patch(root);
    patch(root);
    const kt = readFileSync(activity, "utf8");
    const body = (name) => {
      const at = kt.indexOf(`override fun ${name}(`);
      return kt.slice(at, kt.indexOf("\n  }\n", at));
    };
    // Given back before anything else happens on the way out; taken only once the app is in front.
    assert.match(body("onPause"), /\{\n\s+PadUsb\.inFront\(false\)\n\s+super\.onPause\(\)/);
    assert.match(body("onResume"), /super\.onResume\(\)\n\s+PadUsb\.inFront\(true\)/);
    assert.match(body("onDestroy"), /\{\n\s+if \(isFinishing\) PadUsb\.closed\(\)\n/);
    assert.match(body("onCreate"), /super\.onCreate\(savedInstanceState\)\n\s+PadUsb\.start\(this\)/);
    assert.equal(count(kt, "PadUsb."), 4);

    const usb = readFileSync(join(dirname(activity), "PadUsb.kt"), "utf8");
    // The controllers it knows; the Portal's own only by its own switch.
    assert.match(usb, /DUALSENSE = 0x0ce6\n/);
    assert.match(usb, /DUALSENSE_EDGE = 0x0df2\n/);
    assert.match(usb, /PORTAL = 0x0e45\n/);
    // A Portal's own controller names itself with a plain DualSense's number.
    assert.ok(usb.includes("(portal && (it == PORTAL || it == DUALSENSE))"));
    // Android's own dialog, once per controller, never again after a "no" until asked for.
    assert.equal(count(usb, "manager.requestPermission("), 1);
    assert.ok(usb.indexOf("if (refusedFor == device.deviceName) return answer(REFUSED)") < usb.indexOf("manager.requestPermission("));
    assert.ok(usb.includes("PendingIntent.FLAG_IMMUTABLE"));
    assert.match(usb, /if \(Build\.VERSION\.SDK_INT >= 33\) \{\n\s+[^\n]+Context\.RECEIVER_NOT_EXPORTED\)/);
    // Rust is the only owner of the descriptor, and Kotlin never claims.
    assert.match(usb, /ParcelFileDescriptor\.fromFd\(connection\.fileDescriptor\)\.detachFd\(\)[\s\S]+finally \{\n\s+connection\.close\(\)/);
    assert.ok(!/claimInterface|releaseInterface|serialNumber/.test(usb));
    // The names Rust looks up and exports.
    const rust = readFileSync(join(repo, "client/src-tauri/src/commands/pad_usb_android.rs"), "utf8");
    for (const f of ["front", "gone", "heal"]) {
      assert.equal(count(usb, `external fun ${f}(`), 1, f);
      assert.ok(rust.includes(`fn Java_com_phantomptr_ps5upload_PadUsb_${f}(`), f);
    }
    assert.ok(rust.includes('"(ZZZ)[I"') && usb.includes("fun open(dualsense: Boolean, portal: Boolean, open: Boolean): IntArray"));
    assert.ok(rust.includes('"about", "()[I"') && usb.includes("fun about(): IntArray"));
    // Fine vibration: what Rust decides by, and the words the two agree on.
    assert.ok(rust.includes('"sound", "()Ljava/lang/String;"') && usb.includes("fun sound(): String"));
    assert.ok(usb.includes('Build.BRAND.equals("playstation", ignoreCase = true), pad, haptics)'));
    assert.ok(usb.includes("Build.VERSION.SDK_INT >= 29 && AudioManager.isHapticPlaybackSupported()"));
    assert.ok(usb.includes("append('\\t')"));
    for (const [name, value] of [["NONE", 0], ["ASKING", 1], ["REFUSED", 2], ["ALLOWED", 4]]) {
      assert.ok(usb.includes(`const val ${name} = ${value}\n`) && rust.includes(`const ${name}: jint = ${value};`), name);
    }
    const pro = readFileSync(join(root, "client/src-tauri/gen/android/app/ps5upload-padusb.pro"), "utf8");
    assert.match(pro, /-keep class com\.phantomptr\.ps5upload\.PadUsb \{ \*; \}/);
    // Devices without USB still get the app, and nothing new is asked for at install.
    const manifest = readFileSync(join(root, "client/src-tauri/gen/android/app/src/main/AndroidManifest.xml"), "utf8");
    assert.equal(count(manifest, '<uses-feature android:name="android.hardware.usb.host" android:required="false" />'), 1);
    assert.ok(!/USB_PERMISSION|MANAGE_USB|USB_DEVICE_ATTACHED/.test(manifest));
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
