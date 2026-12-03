; 安装收尾钩子：修复快捷方式图标。
;
; 背景：electron-builder 在升级安装时启用 keepShortcuts 机制，开始菜单快捷方式只做重命名、
; 不重新创建。如果旧版本的快捷方式图标路径为空，升级后依然为空，而 Windows 任务栏会按
; AUMID 找到这条快捷方式取图标，于是任务栏显示成通用「文档」图标（而不是 exe 自带的应用图标）。
;
; 这里在安装收尾无条件用 exe 图标重建开始菜单 / 桌面快捷方式，并重新写入 AUMID，保证
; 全新安装和升级安装都能拿到正确图标。
!macro customInstall
  ${If} ${FileExists} "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${EndIf}
  ${If} ${FileExists} "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}
  ; 通知外壳刷新图标缓存
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
