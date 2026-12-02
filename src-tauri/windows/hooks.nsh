; Menú contextual del Explorador: "Abrir en Brisa".
; Se registra por usuario (HKCU), así no necesita permisos de administrador.

!macro BRISA_ADD_MENU KEY
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\Brisa" "" "Abrir en Brisa"
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\Brisa" "Icon" "$INSTDIR\brisa.exe,0"
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\Brisa\command" "" '"$INSTDIR\brisa.exe" --cwd "%V"'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro BRISA_ADD_MENU "Directory"
  !insertmacro BRISA_ADD_MENU "Directory\Background"
  !insertmacro BRISA_ADD_MENU "Drive"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Brisa"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Brisa"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\Brisa"
!macroend
