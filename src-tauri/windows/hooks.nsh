; Installer hooks (tauri.conf.json, bundle.windows.nsis.installerHooks).

!define LOT_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define LOT_ELECTRON_FOLDER "\Programs\league-of-tokens\"

; Sets $R9 to 1 when $R8 contains LOT_ELECTRON_FOLDER, else to 0. StrCmp ignores case.
Function LotIsElectronCommand
  Push $R0
  Push $R1
  Push $R2
  StrCpy $R9 0
  StrLen $R1 "${LOT_ELECTRON_FOLDER}"
  StrCpy $R0 0
  lot_search:
    StrCpy $R2 $R8 $R1 $R0
    StrCmp $R2 "" lot_search_done
    StrCmp $R2 "${LOT_ELECTRON_FOLDER}" 0 lot_search_next
      StrCpy $R9 1
      Goto lot_search_done
    lot_search_next:
    IntOp $R0 $R0 + 1
    Goto lot_search
  lot_search_done:
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; The Electron versions (1.6.1 and before) were installed in their own folder. Updating from one runs this installer;
; their uninstaller removes them first, so one app is left. Their settings and session, in AppData\Roaming\League of
; Tokens, stay for this app to take over. Open at login was a Run entry starting their program: it is replaced by a
; note in that folder, from which the app turns on its own entry (carry_over_login_item in main.rs).
!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$LOCALAPPDATA\Programs\league-of-tokens\Uninstall League of Tokens.exe" 0 lot_no_electron
    Push $R6
    Push $R7
    Push $R8
    Push $R9
    StrCpy $R7 0
    lot_run_entries:
      EnumRegValue $R6 HKCU "${LOT_RUN_KEY}" $R7
      StrCmp $R6 "" lot_run_entries_done
      ReadRegStr $R8 HKCU "${LOT_RUN_KEY}" $R6
      Call LotIsElectronCommand
      StrCmp $R9 1 0 lot_next_entry
        DeleteRegValue HKCU "${LOT_RUN_KEY}" $R6
        CreateDirectory "$APPDATA\League of Tokens"
        FileOpen $R9 "$APPDATA\League of Tokens\open-at-login" w
        FileClose $R9
        ; The entries after it moved up one place.
        Goto lot_run_entries
      lot_next_entry:
      IntOp $R7 $R7 + 1
      Goto lot_run_entries
    lot_run_entries_done:
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
    ExecWait '"$LOCALAPPDATA\Programs\league-of-tokens\Uninstall League of Tokens.exe" /S /currentuser _?=$LOCALAPPDATA\Programs\league-of-tokens'
    RMDir /r "$LOCALAPPDATA\Programs\league-of-tokens"
  lot_no_electron:
!macroend

; An Electron version installing its update asks for the app to start again afterwards.
!macro NSIS_HOOK_POSTINSTALL
  ClearErrors
  ${GetOptions} $CMDLINE "--force-run" $R0
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
!macroend
