; Runs before the setup looks for a running PS5Upload (tauri.conf.json, bundle.windows.nsis).
;
; An update is started by PS5Upload itself, which quits right after. The setup's own check ends a
; running app, and when that app is just leaving by itself the check fails: "Failed to kill
; PS5Upload", the setup gives up, and nothing opens again (3 of 4 updates to 14.0.21 on Windows 11).
; So with /UPDATE the setup first waits for the app to be gone. It is in the setup and not in the
; app, because it is an older app that starts the setup of a newer version.
;
; Windows lets nobody open a running program's file for writing: that is the look. Nothing is
; written. The app ends itself 15 s after it started to quit at the latest (self_install.rs), so 16 s
; are enough; if the file is still in use then, the setup's own check goes on as before.
!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    Push $R8
    Push $R9
    StrCpy $R9 0
    ${Do}
      ClearErrors
      FileOpen $R8 "$INSTDIR\${MAINBINARYNAME}.exe" a
      ${IfNot} ${Errors}
        FileClose $R8
        ; The file is free a moment before Windows has the process off its list.
        Sleep 500
        ${ExitDo}
      ${EndIf}
      Sleep 250
      IntOp $R9 $R9 + 1
    ${LoopUntil} $R9 >= 64
    ClearErrors
    Pop $R9
    Pop $R8
  ${EndIf}
!macroend
