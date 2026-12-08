; Installer hooks (tauri.conf.json, bundle.windows.nsis.installerHooks).

; The Electron versions (1.6.1 and before) were installed in their own folder. Updating from one runs this installer;
; their uninstaller removes them first, so one app is left. Their settings and session, in AppData\Roaming\League of
; Tokens, stay for this app to take over.
!macro NSIS_HOOK_PREINSTALL
  IfFileExists "$LOCALAPPDATA\Programs\league-of-tokens\Uninstall League of Tokens.exe" 0 +3
    ExecWait '"$LOCALAPPDATA\Programs\league-of-tokens\Uninstall League of Tokens.exe" /S /currentuser _?=$LOCALAPPDATA\Programs\league-of-tokens'
    RMDir /r "$LOCALAPPDATA\Programs\league-of-tokens"
!macroend

; An Electron version installing its update asks for the app to start again afterwards.
!macro NSIS_HOOK_POSTINSTALL
  ClearErrors
  ${GetOptions} $CMDLINE "--force-run" $R0
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
!macroend
