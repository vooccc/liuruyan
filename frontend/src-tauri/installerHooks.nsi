; ============================================================
;   柳如烟 NSIS 安装/卸载自定义扩展钩子 (installerHooks.nsi)
; ============================================================

; 轮询检测目标文件是否可独占写入（无写锁且未被进程映像占用）。
; 仅在文件已存在时探测，不会创建空文件，也不会修改文件内容或时间戳。
; 参数：
;   targetPath   - 目标文件绝对路径（如 $INSTDIR\liuruyan-agent.exe）
;   processName  - 超时兜底 taskkill 使用的精确进程名（留空则仅等待不强杀）
;   maxAttempts  - 最大轮询次数（每次间隔 200ms）
;   killAfter    - 第几次轮询仍被占用时执行一次 taskkill /F /T /IM（0 表示不执行）
;   waitMsg      - 检测到文件确实被占用时打印的进度提示（留空则不打印）
!macro LRY_WaitFileUnlocked targetPath processName maxAttempts killAfter waitMsg
  !define _LRY_UID ${__LINE__}_${__COUNTER__}
  ${If} ${FileExists} "${targetPath}"
    StrCpy $R7 0
    _lry_wait_loop_${_LRY_UID}:
      IntOp $R7 $R7 + 1
      StrCpy $R9 "${targetPath}"
      ; GENERIC_WRITE(0x40000000), dwShareMode=0, OPEN_EXISTING(3), FILE_ATTRIBUTE_NORMAL(0x80)
      System::Call 'kernel32::CreateFileW(w R9, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0)p.R8 ?e'
      Pop $R6
      ; 32-bit NSIS 下 INVALID_HANDLE_VALUE 为 -1；打开成功说明文件已无占用，立即关闭句柄
      ${If} $R8 P<> -1
        System::Call 'kernel32::CloseHandle(p R8)'
        Goto _lry_wait_done_${_LRY_UID}
      ${EndIf}
      ; ERROR_FILE_NOT_FOUND(2) / ERROR_PATH_NOT_FOUND(3)：文件已不存在，无需等待
      ${If} $R6 = 2
      ${OrIf} $R6 = 3
        Goto _lry_wait_done_${_LRY_UID}
      ${EndIf}
      !if "${waitMsg}" != ""
        ${If} $R7 = 1
          DetailPrint "${waitMsg}"
        ${EndIf}
      !endif
      ${If} $R7 >= ${maxAttempts}
        Goto _lry_wait_done_${_LRY_UID}
      ${EndIf}
      !if "${processName}" != ""
        !if ${killAfter} > 0
          ${If} $R7 = ${killAfter}
            nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${processName}"'
            Pop $R6
          ${EndIf}
        !endif
      !endif
      Sleep 200
      Goto _lry_wait_loop_${_LRY_UID}
    _lry_wait_done_${_LRY_UID}:
  ${EndIf}
  !undef _LRY_UID
!macroend

; 统一按“先主进程、后后端”的顺序关闭旧实例并确认 EXE 文件锁完全释放：
; - 避免先杀后端触发旧主进程 750ms 崩溃看门狗自动重启后端；
; - 避免 NSIS 内置 CheckIfAppIsRunning 的固定 Sleep 500 不够导致写入报“无法打开要写入的文件”；
; - 精确匹配 liuruyan-agent.exe，不会影响开发版进程 liuruyan-agent-dev.exe。
!macro LRY_StopProcessesAndWaitUnlock gracefulMainWait
  !if ${gracefulMainWait} = 1
    ; 应用内自动更新模式（/UPDATE）：先给主进程最多 5s 完成后端优雅停机与 SQLite 收口
    ${If} $UpdateMode = 1
      !insertmacro LRY_WaitFileUnlocked "$INSTDIR\liuruyan-agent.exe" "" 25 0 "正在等待旧版柳如烟退出..."
    ${EndIf}
  !endif

  !insertmacro CheckIfAppIsRunning "liuruyan-agent.exe" "柳如烟"
  !insertmacro LRY_WaitFileUnlocked "$INSTDIR\liuruyan-agent.exe" "liuruyan-agent.exe" 50 10 "正在等待主程序文件释放..."

  ; 主进程退出后 Windows Job Object 会自动回收其后端子进程；先短暂等待，避免弹出第二次确认框
  !insertmacro LRY_WaitFileUnlocked "$INSTDIR\backend-dist\liuruyan-backend.exe" "" 10 0 ""
  !insertmacro CheckIfAppIsRunning "liuruyan-backend.exe" "柳如烟后端服务"
  !insertmacro LRY_WaitFileUnlocked "$INSTDIR\backend-dist\liuruyan-backend.exe" "liuruyan-backend.exe" 50 10 "正在等待后端服务文件释放..."
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; 覆盖升级安装前按序退出旧版主进程与后台服务，并等待文件锁释放
  !insertmacro LRY_StopProcessesAndWaitUnlock 1
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; 卸载前同样先关主进程再关后台服务，并等待文件锁释放
  !insertmacro LRY_StopProcessesAndWaitUnlock 0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 用户卸载时若勾选了“删除用户数据”（DeleteAppDataCheckboxState = 1）
  ; 并且不是平滑升级覆盖安装模式（UpdateMode <> 1）
  ; 彻底清理后端用户数据目录（包括角色、会话、记忆等）
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RMDir /r "$PROFILE\.liuruyan"
  ${EndIf}
!macroend
