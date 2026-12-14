; Extra registry entries so Windows lists PDF Reader as a choice for .pdf files
; in Settings > Apps > Default apps and in "Open with". Tauri's own file
; association (bundle.fileAssociations in tauri.conf.json) creates the
; PdfReader.Document ProgID; these entries advertise it to Windows.
; Windows 10/11 never lets an installer silently take over the default: the
; user still picks PDF Reader once, in Settings or the "Open with" dialog.

!define PDFREADER_PROGID "PdfReader.Document"
!define PDFREADER_CAPS "Software\${MANUFACTURER}\${PRODUCTNAME}\Capabilities"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\.pdf\OpenWithProgids" "${PDFREADER_PROGID}" ""
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".pdf" ""
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  WriteRegStr SHCTX "${PDFREADER_CAPS}" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${PDFREADER_CAPS}" "ApplicationDescription" "Fast, read-only PDF reader"
  WriteRegStr SHCTX "${PDFREADER_CAPS}\FileAssociations" ".pdf" "${PDFREADER_PROGID}"
  WriteRegStr SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}" "${PDFREADER_CAPS}"
  ; Tell Explorer that file associations changed.
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegValue SHCTX "Software\Classes\.pdf\OpenWithProgids" "${PDFREADER_PROGID}"
  DeleteRegKey SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe"
  DeleteRegValue SHCTX "Software\RegisteredApplications" "${PRODUCTNAME}"
  DeleteRegKey SHCTX "${PDFREADER_CAPS}"
  System::Call "shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)"
!macroend
