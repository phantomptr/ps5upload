# Optional FW 4.03 Remote Play connection status

Firmware 4.03 lacks the later Remote Play setting for hiding the connection status. This
experimental helper option prevents the persistent "Remote Play connected." indicator.

## Use

In **PS5Upload Minion → Settings**, turn on **Hide Remote Play connection status (experimental, FW 4.03)**.
It is off by default and appears only when the helper verifies actual firmware 4.03.
The setting is saved for the **next helper start**. Close the room and disconnect P2 before
restarting/re-sending the helper, then connect P2. Saving the preference does not change a
running display operation or dismiss an indicator that is already visible.

To restore the indicator, turn the setting off and restart the PS5. Stopping or replacing the
helper alone does not restore an applied RAM change. If the setting stays enabled, a subsequent
helper start on verified 4.03 applies it again. The preference is stored alongside the existing
Minion settings; the display operation does not modify console executables or system settings.

## Scope and failure behavior

The SDK implementation is included in the ordinary helper build and uses facilities already
provided by its homebrew environment. No separately running ps5debug server is required.
Before accepting guest calls, the helper reads the opt-in, verifies firmware and the complete
known display callback, applies the fixed display-result change once and verifies the complete
result. Other/unknown firmware and unfamiliar implementations are skipped. It does not filter
general notifications or change controller/account state. The startup result is logged.

SDK refusals and uncertain outcomes are not retried and have no fallback. Native calls have no
verified timeout and can hang startup. The SDK's exact-name module lookup returns its first
match; global uniqueness of duplicate module names is not independently established. The live
instruction change is not guaranteed atomic. Failure can crash ShellUI, disconnect Remote Play
or require a PS5 restart. This remains an opt-in experiment with one-console evidence.

## Validation

The CI-built helper was tested on one firmware 4.03 console after a fresh restart, with
ps5debug stopped. The owner confirmed:

- With the default-off preference, the native connection indicator and an ordinary join
  notification appeared.
- Saving the preference changed the saved value without invoking the display operation.
  The next helper start applied and verified the change; the connection indicator stayed
  hidden across P2 connect/disconnect/reconnect.
- Games launched and P1/P2 controlled the game separately. A deliberately triggered ordinary
  notification appeared on the TV and stream while the connection indicator stayed hidden.
- Turning the preference off, restarting the console and reloading the same helper preserved
  the off value and restored the native connection indicator on TV and stream.

The Ubuntu helper/installer build and complete macOS 15 payload self-test lane passed. The
banner and settings C self-tests each passed 20 stress rounds. Portable mocked policy and
settings tests are part of `make test-payload`; they cover refusal, identity/bounds changes,
verification failures, a single write attempt, default-off persistence and unsupported firmware.
They do not exercise native SDK access or replace hardware testing. Other consoles/firmware
and extended stability are not established by this single-console trial.
