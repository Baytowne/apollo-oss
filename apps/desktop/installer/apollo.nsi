; Per-user Apollo installer, built by scripts/package-desktop.mjs (makensis -DVERSION -DSOURCE -DOUTFILE -DICON
; -DPRODUCT -DAUMID). No administrator rights. Installs %LOCALAPPDATA%\Programs\<PRODUCT> with a Start Menu shortcut and an
; Apps & features entry, so Apollo and Apollo Canary install side by side: each has its own folder, shortcut, uninstall
; entry and AppUserModelID. The profile (%APPDATA%\@apollo\<profile>) and the core home (%USERPROFILE%\.apollo[ -canary])
; are never touched, by install or uninstall. /S installs silently; /S /UPDATE is the app's own update (waits for Apollo to
; close, installs, reopens it).
!ifndef PRODUCT
  !define PRODUCT "Apollo"
!endif
!ifndef AUMID
  !define AUMID "dev.apollo.desktop"
!endif
Unicode true
!include "MUI2.nsh"
!include "StrFunc.nsh"
${UnStrStr}
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!insertmacro GetParameters
!insertmacro GetOptions

!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT}"
!define PROTOCOL "Software\Classes\apollo\shell\open\command"
!define AUMID_KEY "Software\Classes\AppUserModelId\${AUMID}"
Name "${PRODUCT}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ManifestDPIAware true
BrandingText "Apollo ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "CompanyName" "Apollo"
VIAddVersionKey "FileDescription" "Apollo installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" ""

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Apollo.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Apollo"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; "1" when the app's Update button started this setup (/UPDATE): wait for Apollo to close and reopen it afterwards.
Var Update
Function .onInit
  StrCpy $Update ""
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  IfErrors +2
    StrCpy $Update "1"
FunctionEnd
Function un.onInit
  StrCpy $Update ""
FunctionEnd

; Apollo.exe is in use while the app, its core or a plugin runs. Opening it for writing is the test: renaming a
; running program succeeds on Windows, so the rename this used through 1.0.9 let a setup run over an open Apollo.
; With /UPDATE (the app's Update button, channel-apply.ts) the setup waits up to two minutes for Apollo to close,
; and reopens the old Apollo if it never does; otherwise it asks once and stops.
!macro RequireClosed EXE
  StrCpy $R1 0
  ${Do}
    ${IfNot} ${FileExists} "${EXE}"
      ${ExitDo}
    ${EndIf}
    ClearErrors
    FileOpen $R0 "${EXE}" a
    ${IfNot} ${Errors}
      FileClose $R0
      ${ExitDo}
    ${EndIf}
    ${If} $Update != "1"
      MessageBox MB_ICONSTOP "Close Apollo, then try again." /SD IDOK
      Abort
    ${EndIf}
    IntOp $R1 $R1 + 1
    ${If} $R1 > 240
      Exec '"${EXE}"'
      Abort
    ${EndIf}
    Sleep 500
  ${Loop}
!macroend

Section "Apollo"
  !insertmacro RequireClosed "$INSTDIR\Apollo.exe"
  ; An upgrade replaces the whole app; nothing from the old version lingers.
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  ; Bundles downloaded from a remote core would outrank this copy; the app fetches the core's current release again.
  RMDir /r "$LOCALAPPDATA\Apollo\app-updates"
  SetOutPath "$INSTDIR"
  File /r "${SOURCE}\*"
  WriteUninstaller "$INSTDIR\Uninstall Apollo.exe"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\Apollo.exe" "" "$INSTDIR\Apollo.exe" 0 SW_SHOWNORMAL "" "${PRODUCT}"
  WriteRegStr HKCU "${UNINST}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST}" "Publisher" "${PRODUCT}"
  WriteRegStr HKCU "${UNINST}" "DisplayIcon" "$INSTDIR\Apollo.exe,0"
  WriteRegStr HKCU "${UNINST}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST}" "UninstallString" '"$INSTDIR\Uninstall Apollo.exe"'
  WriteRegStr HKCU "${UNINST}" "QuietUninstallString" '"$INSTDIR\Uninstall Apollo.exe" /S'
  WriteRegDWORD HKCU "${UNINST}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST}" "NoRepair" 1
  ; Notifications name the app by its AppUserModelID (main.ts); without this they would show the raw id.
  WriteRegStr HKCU "${AUMID_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${AUMID_KEY}" "IconUri" "$INSTDIR\resources\app\apps\desktop\assets\Apollo.ico"
  StrCmp $Update "1" 0 +2
    Exec '"$INSTDIR\Apollo.exe"'
SectionEnd

Section "Uninstall"
  !insertmacro RequireClosed "$INSTDIR\Apollo.exe"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  DeleteRegKey HKCU "${UNINST}"
  DeleteRegKey HKCU "${AUMID_KEY}"
  ; The apollo:// handler the app registered for itself, only while it still points at this install.
  ReadRegStr $0 HKCU "${PROTOCOL}" ""
  ${UnStrStr} $1 $0 "$INSTDIR\Apollo.exe"
  StrCmp $1 "" +2
    DeleteRegKey HKCU "Software\Classes\apollo"
SectionEnd
