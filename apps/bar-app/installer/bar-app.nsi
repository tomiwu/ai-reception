!include "MUI2.nsh"

; CI gives the version from Cargo.toml: makensis /DAPP_VERSION=<version> bar-app.nsi
!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif

Name "ai-reception bar app"
OutFile "bar-app-setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\ai-reception\bar-app"
RequestExecutionLevel user

; The same value name as RUN_VALUE_NAME in apps/bar-app-core/src/autostart.rs.
!define REG_RUN_NAME "ai-reception-bar-app"
!define REG_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define REG_APPROVED_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; The app runs all the time. Stop it, so that its exe file is not locked.
!macro StopApp
    nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM bar-app.exe'
    Sleep 500
!macroend

Section "Install"
    !insertmacro StopApp
    SetOutPath "$INSTDIR"
    File "..\..\..\target\release\bar-app.exe"
    WriteUninstaller "$INSTDIR\uninstall.exe"
    CreateDirectory "$SMPROGRAMS\ai-reception"
    CreateShortCut "$SMPROGRAMS\ai-reception\Bar app.lnk" "$INSTDIR\bar-app.exe"
    WriteRegStr HKCU "${REG_RUN_KEY}" "${REG_RUN_NAME}" '"$INSTDIR\bar-app.exe"'
    Exec '"$INSTDIR\bar-app.exe"'
SectionEnd

Section "Uninstall"
    !insertmacro StopApp
    DeleteRegValue HKCU "${REG_RUN_KEY}" "${REG_RUN_NAME}"
    DeleteRegValue HKCU "${REG_APPROVED_KEY}" "${REG_RUN_NAME}"
    Delete "$INSTDIR\bar-app.exe"
    Delete "$INSTDIR\uninstall.exe"
    Delete "$SMPROGRAMS\ai-reception\Bar app.lnk"
    RMDir "$SMPROGRAMS\ai-reception"
    RMDir "$INSTDIR"
SectionEnd
