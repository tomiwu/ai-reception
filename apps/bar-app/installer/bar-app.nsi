!include "MUI2.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.1.0"
!endif

Name "ai-reception bar app"
OutFile "bar-app-setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\ai-reception\bar-app"
RequestExecutionLevel user

!define REG_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define REG_RUN_NAME "ai-reception-bar-app"

!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "Install"
    SetOutPath "$INSTDIR"
    File "..\..\..\target\release\bar-app.exe"
    WriteUninstaller "$INSTDIR\uninstall.exe"
    CreateDirectory "$SMPROGRAMS\ai-reception"
    CreateShortCut "$SMPROGRAMS\ai-reception\Bar app.lnk" "$INSTDIR\bar-app.exe"
    WriteRegStr HKCU "${REG_RUN_KEY}" "${REG_RUN_NAME}" "$\"$INSTDIR\bar-app.exe$\""
    WriteRegStr HKCU "Software\ai-reception\bar-app" "Version" "${APP_VERSION}"
SectionEnd

Section -Post
    Exec "$INSTDIR\bar-app.exe"
SectionEnd

Section "Uninstall"
    DeleteRegValue HKCU "${REG_RUN_KEY}" "${REG_RUN_NAME}"
    DeleteRegKey HKCU "Software\ai-reception\bar-app"
    Delete "$INSTDIR\bar-app.exe"
    Delete "$INSTDIR\uninstall.exe"
    Delete "$SMPROGRAMS\ai-reception\Bar app.lnk"
    RMDir "$SMPROGRAMS\ai-reception"
    RMDir "$INSTDIR"
SectionEnd