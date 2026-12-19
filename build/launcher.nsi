; 编译后把程序入口与“多开助手程序”目录放在同一级，目录内容来自 electron-builder --dir。
Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
SetCompress off
Name "多开助手"
Icon "icon.ico"
OutFile "..\dist\多开助手.exe"
!include "FileFunc.nsh"

Section
  IfFileExists "$EXEDIR\多开助手程序\by-app.exe" start
  MessageBox MB_ICONSTOP "找不到多开助手程序目录，请将它与启动程序放在一起。"
  SetErrorLevel 1
  Quit
  start:
  SetOutPath "$EXEDIR\多开助手程序"
  ${GetParameters} $0
  Exec '"$OUTDIR\by-app.exe" $0'
  IfErrors 0 done
  MessageBox MB_ICONSTOP "启动多开助手失败。"
  SetErrorLevel 1
  done:
SectionEnd
