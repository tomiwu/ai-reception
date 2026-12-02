!include "MUI2.nsh"

Name "ai-reception bar app"
OutFile "bar-app-setup.exe"
InstallDir "$LOCALAPPDATA\ai-reception\bar-app"
RequestExecutionLevel user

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
SectionEnd

Section "Uninstall"
    Delete "$INSTDIR\bar-app.exe"
    Delete "$INSTDIR\uninstall.exe"
    Delete "$SMPROGRAMS\ai-reception\Bar app.lnk"
    RMDir "$SMPROGRAMS\ai-reception"
    RMDir "$INSTDIR"
SectionEnd