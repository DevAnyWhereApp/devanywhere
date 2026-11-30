; ============================================================================
; DevAnyWhere Desktop - Windows install isolation (NSIS installer hooks)
;
; X1b ADAPTATION NOTE (2026-10-31)
;   This file is absorbed from the v3 host (harvest checklist row
;   `APP/src-tauri/nsis/hooks.nsh`). v3 shared the product name "DevAnyWhere"
;   with the v2/0.9.x lines, which is the collision the quarantine below
;   solves. This product is renamed - productName "DevAnyWhere Desktop",
;   binary `devanywhere-desktop.exe` - so the template now derives
;   `...\Uninstall\DevAnyWhere Desktop`, a key no other line writes.
;   DVA_SHARED_UNINST_KEY and DVA_OWN_UNINST_KEY therefore hold the same value
;   by construction: the quarantine still guards that key against any entry
;   that is not ours (a future name-reuse bug), the $INSTDIR re-assertion still
;   refuses to land inside a directory another DevAnyWhere owns, and the four
;   hook points are kept so a future rename inherits the defense instead of
;   re-inventing it. The v3 narrative below is kept as the record of the
;   measured failure chain this structure answers.
;
; WHY THIS FILE EXISTS
;   The NSIS bundle of this product and every DevAnyWhere that came before it
;   derive their install location and their registry keys from the *product
;   name*, which is still "DevAnyWhere" on all three lines. Without an
;   override, `bundle.windows.nsis.installMode = "currentUser"` resolves to
;
;       $LOCALAPPDATA\DevAnyWhere          <- v2's data and program directory
;
;   and the template's `RestorePreviousInstallLocation` reads
;   `HKCU\Software\DevAnyWhere\DevAnyWhere`, which on a machine that carries
;   the v2 line holds `C:\DevAnyWhere` (v2.0.0) - the v0.9.x line uses
;   `C:\Program Files\DevAnyWhere`. Measured on the build farm's Windows
;   machine (2026-09-15), installing this bundle without an override would:
;     * land inside a v2 directory and later delete `DevAnyWhere.exe`, the
;       file the previous line runs from (the template removes the previous
;       `MainBinaryName` it reads from the shared uninstall key),
;     * overwrite the previous line's Add/Remove entry, whose key name is
;       `...\Uninstall\DevAnyWhere` for both products,
;     * let the installer's "reinstall" page offer to run the *previous*
;       product's uninstaller, because that page keys off the same shared key.
;
; WHAT IT DOES
;   1. Never installs into a directory that belongs to another DevAnyWhere.
;      The canonical v3 directory is `$LOCALAPPDATA\DevAnyWhere Desktop` - a
;      sibling, not a child, of v2's directory: a child (`DevAnyWhere\v3`)
;      would sit inside a tree the v2 uninstaller removes.
;   2. Keeps the other product's Add/Remove entry: that entry is taken out of
;      the shared key before the template can rewrite it, and put back once
;      this product has published its own entry under a name of its own
;      (`...\Uninstall\DevAnyWhere Desktop`).
;   3. Leaves this product updatable: the location is remembered under our own
;      key, so an update lands back in the directory it came from even if the
;      shared location key was overwritten in the meantime. The shared location
;      key itself keeps pointing at this product while it is installed (the
;      template's own write, which the reinstall page reads as the directory to
;      hand to an uninstaller) and is handed back to the other product when
;      this one is uninstalled.
;
; HOW IT PLUGS IN
;   tauri.conf.json -> bundle.windows.nsis.installerHooks = "./nsis/hooks.nsh".
;   The bundler `!include`s this file near the top of installer.nsi, *before*
;   the template defines PRODUCTNAME / UNINSTKEY / SHCTX and before its
;   functions exist. Everything this file needs is therefore re-declared here
;   as DVA_*, and the template's own defines are only referenced from macro
;   bodies, which are expanded where the template inserts them.
;
;   Hook points used, and why each one:
;     * MUI_PAGE_CUSTOMFUNCTION_SHOW - the welcome page's show callback. The
;       template sets the *pre* callback on that page (to skip it when
;       passive) but leaves show free. It is the only code that runs after
;       `.onInit` and before the template's reinstall page reads the registry,
;       so the quarantine has to happen here (or in PREINSTALL, which covers
;       silent installs - tested: a silent installer runs no page callbacks).
;     * NSIS_HOOK_PREINSTALL  - the always-runs entry point (silent included);
;       re-asserts the two decisions above and fixes `$INSTDIR`, which is what
;       actually decides where `File` writes go.
;     * NSIS_HOOK_POSTINSTALL - publish our own entry, hand the shared one back.
;     * NSIS_HOOK_PREUNINSTALL / POSTUNINSTALL - the template deletes the shared
;       key on uninstall; the foreign entry it holds is taken out first and put
;       back afterwards, and our own key is removed.
;
; ASSUMPTIONS (checked at compile time, not at run time)
;   * `bundle.windows.nsis.installMode = "currentUser"` (HKCU, no elevation).
;     Both tauri.conf.json and the macro below assert it.
;   * The main binary is still `devanywhere-desktop.exe`; it is used as the marker
;     of "this directory is already this product's, upgrade in place".
;   * UTF-8-free file: this script is deliberately ASCII, because NSIS reads
;     scripts in the system code page unless a BOM says otherwise, and this one
;     is compiled on a machine whose code page is not UTF-8.
; ============================================================================

!define DVA_PRODUCT_DIRNAME "DevAnyWhere Desktop"
!define DVA_PRODUCT_DEFAULT_DIR "$LOCALAPPDATA\DevAnyWhere Desktop"
!define DVA_MAIN_EXE "devanywhere-desktop.exe"

; The uninstall key is named after the product, and the product name did not
; change between the lines - so both products write the same key.
!define DVA_SHARED_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevAnyWhere Desktop"
; ... and this is the one this product uses for itself.
!define DVA_OWN_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DevAnyWhere Desktop"
; Where a quarantined foreign entry waits while this product is installed.
!define DVA_STASH_KEY "Software\DevAnyWhere Desktop\installer"

; The name v2 and the 0.9.x line drop into every directory they own. Its
; presence means the directory is theirs, whatever the directory is called.
!define DVA_FOREIGN_MARKER "install-daemon.ps1"

; Set when the entry we quarantined points at the directory this install was
; heading for - i.e. the installer was about to write into the other product's
; home.
Var /GLOBAL DvaForeignEntryPointsHere

; ---------------------------------------------------------------------------
; Welcome-page show callback (GUI installs). Passive installs skip the page
; (the template's pre callback aborts it), silent installs run no page code at
; all; both are covered by NSIS_HOOK_PREINSTALL below.
; ---------------------------------------------------------------------------
!define MUI_PAGE_CUSTOMFUNCTION_SHOW DvaPrepare

; ---------------------------------------------------------------------------
; DvaPrepare - decide, before anything is written, where this install goes and
; whose registry entries survive it. Safe to run more than once.
; ---------------------------------------------------------------------------
Function DvaPrepare
  ; A run that was cancelled after the quarantine (user closed the wizard)
  ; left the foreign entry in the stash. Put it back before deciding anew.
  Call DvaRestoreStash

  ; Take a foreign Add/Remove entry out of the shared key. While it is out,
  ; the template's reinstall page sees no previous installation - so it can
  ; neither offer to uninstall the other product nor run its uninstaller.
  Call DvaQuarantineSharedEntry

  ; ... then make sure this install does not land in the other product's home.
  Call DvaForceSafeInstallDir
FunctionEnd

; ---------------------------------------------------------------------------
; DvaQuarantineSharedEntry - if the shared uninstall key describes an
; installation that is not this product's own, move it to the stash and delete
; it. "This product's own" is decided by the main binary name (see below), not
; by any path, because every path in sight has just been rewritten by the
; template's own previous-location restore.
; ---------------------------------------------------------------------------
Function DvaQuarantineSharedEntry
  ; `MainBinaryName` is what tells the products apart: every line of this
  ; product writes the name of *its* main binary there - the v0.9.x line wrote
  ; app.exe, the v2 line writes DevAnyWhere.exe, this line writes
  ; devanywhere-desktop.exe - and it survives a rescinded install location.
  ; (Do not test the entry against `$INSTDIR`: on a machine that carries v2,
  ; `.onInit` has just restored `$INSTDIR` *to* v2's directory, which would
  ; make v2's entry look like this product's own.)
  ReadRegStr $R8 HKCU "${DVA_SHARED_UNINST_KEY}" "MainBinaryName"
  ${If} $R8 == ""
    Return
  ${EndIf}
  ${If} $R8 == "${DVA_MAIN_EXE}"
    Return
  ${EndIf}

  ; Foreign. Remember whether it points at the very directory we are about to
  ; write into - if it does, the directory choice has to be redone.
  ReadRegStr $R9 HKCU "${DVA_SHARED_UNINST_KEY}" "InstallLocation"
  ${If} $R9 == '"$INSTDIR"'
    StrCpy $DvaForeignEntryPointsHere 1
  ${ElseIf} $R9 == "$INSTDIR"
    StrCpy $DvaForeignEntryPointsHere 1
  ${EndIf}

  DetailPrint "DevAnyWhere Desktop: keeping the existing DevAnyWhere installation's entry for it"
  Call DvaStashSharedEntry
FunctionEnd

; ---------------------------------------------------------------------------
; DvaForceSafeInstallDir - this product never installs into a directory that
; belongs to another DevAnyWhere, and never into a directory that another
; DevAnyWhere will claim. Everything else (a directory the user picked, or the
; directory a previous install of this product used) is honoured.
; ---------------------------------------------------------------------------
Function DvaForceSafeInstallDir
  ; Where this product installed last time, if it did. Written by
  ; NSIS_HOOK_POSTINSTALL under our own key, so the shared location key being
  ; overwritten by the other product does not send an update somewhere else.
  ReadRegStr $R6 HKCU "${DVA_OWN_UNINST_KEY}" "DvaInstallDir"
  ${If} $R6 == ""
    StrCpy $R6 "${DVA_PRODUCT_DEFAULT_DIR}"
  ${Else}
    ${IfNot} ${FileExists} "$R6\${DVA_MAIN_EXE}"
      StrCpy $R6 "${DVA_PRODUCT_DEFAULT_DIR}"
    ${EndIf}
  ${EndIf}

  ; (1) The other product's entry pointed here: it is their home, not ours.
  ${If} $DvaForeignEntryPointsHere == 1
    Goto dwa_dir_move
  ${EndIf}

  ; (2) The canonical v3 directory, or the directory this product used last:
  ; nothing to do.
  StrCmp $INSTDIR "${DVA_PRODUCT_DEFAULT_DIR}" dwa_dir_done
  StrCmp $INSTDIR $R6 dwa_dir_done

  ; (3) A directory called "DevAnyWhere" anywhere is that product's default
  ; name on some line of this product (v2: %LOCALAPPDATA%\DevAnyWhere or
  ; C:\DevAnyWhere; 0.9.x: C:\Program Files\DevAnyWhere), and a directory that
  ; carries their installer script is theirs whatever it is called. The one
  ; exception is a directory that already holds *our* binary - that is a
  ; pre-isolation 3.0.0 install upgrading in place, and moving it would leave
  ; its files behind.
  ${GetFileName} "$INSTDIR" $R7
  ${If} $R7 == "DevAnyWhere"
    ${IfNot} ${FileExists} "$INSTDIR\${DVA_MAIN_EXE}"
      Goto dwa_dir_move
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${DVA_FOREIGN_MARKER}"
    Goto dwa_dir_move
  ${EndIf}

  ; (4) Anything else is the user's choice (or an explicit /D=) - honoured.
  Return

dwa_dir_move:
  DetailPrint "DevAnyWhere Desktop installs to $R6; the other DevAnyWhere install keeps its own directory"
  StrCpy $INSTDIR $R6
  ; The Install section already ran SetOutPath for the old directory; point
  ; every following File command at the new one.
  SetOutPath $INSTDIR
dwa_dir_done:
FunctionEnd

; ---------------------------------------------------------------------------
; NSIS_HOOK_PREINSTALL - always runs, silent included. The dir decision is
; made here again because a GUI user may have changed it on the directory page
; after DvaPrepare ran.
; ---------------------------------------------------------------------------
!macro NSIS_HOOK_PREINSTALL
  !if "${INSTALLMODE}" != "currentUser"
    !error "nsis/hooks.nsh assumes bundle.windows.nsis.installMode = currentUser (HKCU). Change one, change the other."
  !endif
  Call DvaPrepare
!macroend

; ---------------------------------------------------------------------------
; NSIS_HOOK_POSTINSTALL - the template has just written this product's entry
; into the shared key. Give this product an entry of its own, then hand the
; shared key back to whoever held it before (or drop it if nobody did).
; ---------------------------------------------------------------------------
!macro NSIS_HOOK_POSTINSTALL
  !if "${DVA_SHARED_UNINST_KEY}" == "${DVA_OWN_UNINST_KEY}"
    ; Collapsed-key form (this product owns its namespace): the entry the
    ; template just wrote into that key IS this product's own uninstall entry.
    ; Publishing a copy is a self-copy, and the shared-key delete below would
    ; strip this product from Add/Remove Programs right after install. What
    ; remains is the directory memory, written under our own key.
    WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "DvaInstallDir" "$INSTDIR"
    ReadRegStr $R9 HKCU "${DVA_STASH_KEY}" "Stashed"
    ${If} $R9 != ""
      ; A foreign entry squatted this key (a future line reusing our name):
      ; hand it its data back. Our files and the directory memory stand.
      Call DvaRestoreStash
    ${EndIf}
  !else
    Call DvaPublishOwnUninstallEntry

    ReadRegStr $R9 HKCU "${DVA_STASH_KEY}" "Stashed"
    ${If} $R9 == ""
      ; Nothing was quarantined: the shared entry is this product's alone and a
      ; copy of it now exists under our own name - drop the ambiguous one.
      DeleteRegKey HKCU "${DVA_SHARED_UNINST_KEY}"
    ${Else}
      Call DvaRestoreStash
    ${EndIf}
  !endif
!macroend

; ---------------------------------------------------------------------------
; DvaPublishOwnUninstallEntry - copy the entry the template wrote into a key of
; our own, under a name that can coexist with the other line's entry. The
; display name is the one value that has to differ.
; ---------------------------------------------------------------------------
Function DvaPublishOwnUninstallEntry
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "DisplayName" "DevAnyWhere Desktop"

  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayIcon"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "DisplayIcon" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayVersion"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "DisplayVersion" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "Publisher"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "Publisher" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "InstallLocation"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "InstallLocation" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "UninstallString"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "UninstallString" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "MainBinaryName"
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "MainBinaryName" "$R0"
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "EstimatedSize"
  WriteRegDWORD HKCU "${DVA_OWN_UNINST_KEY}" "EstimatedSize" $R0
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "NoModify"
  WriteRegDWORD HKCU "${DVA_OWN_UNINST_KEY}" "NoModify" $R0
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "NoRepair"
  WriteRegDWORD HKCU "${DVA_OWN_UNINST_KEY}" "NoRepair" $R0

  ; The directory this product installed into - unquoted, because this value is
  ; read by DvaForceSafeInstallDir, not by Add/Remove Programs. (The template's
  ; own InstallLocation value is quoted and stays that way.)
  WriteRegStr HKCU "${DVA_OWN_UNINST_KEY}" "DvaInstallDir" "$INSTDIR"
FunctionEnd

; ---------------------------------------------------------------------------
; NSIS_HOOK_PREUNINSTALL - the template is about to DeleteRegKey the shared
; key. On a machine that also carries the other product, that key holds *their*
; entry (this installer handed it back when it ran). Take it out first.
; ---------------------------------------------------------------------------
!macro NSIS_HOOK_PREUNINSTALL
  ; On a machine that also carries the other product, the shared key holds
  ; *their* entry (this installer handed it back when it ran) and the template
  ; is about to delete that key. Same discriminator as at install time: the
  ; main binary name says whose entry it is.
  ReadRegStr $R8 HKCU "${DVA_SHARED_UNINST_KEY}" "MainBinaryName"
  ${If} $R8 != ""
    ${If} $R8 != "${DVA_MAIN_EXE}"
      Call un.DvaStashSharedEntry
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; The shared location key (HKCU\Software\DevAnyWhere\DevAnyWhere) is what an
  ; installer of either line uses to restore its previous directory. While this
  ; line was installed it pointed at this line's directory; now that this line
  ; is leaving, hand it back to the product that stays - otherwise that
  ; product's next install would be told to land in a directory that no longer
  ; belongs to it.
  ReadRegStr $R8 HKCU "${DVA_STASH_KEY}" "ForeignInstallDir"
  ${If} $R8 != ""
    WriteRegStr HKCU "Software\DevAnyWhere\DevAnyWhere" "" "$R8"
  ${EndIf}

  ; Our own entry is ours to remove; the template has never heard of it.
  DeleteRegKey HKCU "${DVA_OWN_UNINST_KEY}"
  ; ... and the other product's entry goes back where it was.
  Call un.DvaRestoreStash
!macroend

; ---------------------------------------------------------------------------
; The stash. One implementation, two entry points: the installer and the
; uninstaller each need their own copy of the function.
; ---------------------------------------------------------------------------
!macro DVA_STASH_SHARED_ENTRY_BODY
  WriteRegStr HKCU "${DVA_STASH_KEY}" "Stashed" "1"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayName"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "DisplayName" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayIcon"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "DisplayIcon" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayVersion"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "DisplayVersion" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "Publisher"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "Publisher" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "InstallLocation"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "InstallLocation" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "UninstallString"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "UninstallString" "$R0"
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "MainBinaryName"
  WriteRegStr HKCU "${DVA_STASH_KEY}" "MainBinaryName" "$R0"
  ; The directory the quarantined product lives in, unquoted. The template
  ; stores it quoted for Add/Remove Programs; v2's own installer reads it back
  ; unquoted, so the quotes have to go before this value can be handed back
  ; (see NSIS_HOOK_POSTUNINSTALL).
  ReadRegStr $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "InstallLocation"
  StrCpy $R1 $R0 1
  StrCmp $R1 '"' 0 dva_stash_dir_ready
    StrCpy $R0 $R0 '' 1
    StrLen $R1 $R0
    IntOp $R1 $R1 - 1
    StrCpy $R0 $R0 $R1
  dva_stash_dir_ready:
  WriteRegStr HKCU "${DVA_STASH_KEY}" "ForeignInstallDir" "$R0"
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "EstimatedSize"
  WriteRegDWORD HKCU "${DVA_STASH_KEY}" "EstimatedSize" $R0
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "NoModify"
  WriteRegDWORD HKCU "${DVA_STASH_KEY}" "NoModify" $R0
  ReadRegDWORD $R0 HKCU "${DVA_SHARED_UNINST_KEY}" "NoRepair"
  WriteRegDWORD HKCU "${DVA_STASH_KEY}" "NoRepair" $R0
  ; Out of the registry: with this gone, the template's reinstall page (and
  ; anything else that keys off the product name) sees no previous install.
  DeleteRegKey HKCU "${DVA_SHARED_UNINST_KEY}"
!macroend

!macro DVA_RESTORE_STASH_BODY
  ReadRegStr $R9 HKCU "${DVA_STASH_KEY}" "Stashed"
  StrCmp $R9 "" dva_restore_done

  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "DisplayName"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayName" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "DisplayIcon"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayIcon" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "DisplayVersion"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "DisplayVersion" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "Publisher"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "Publisher" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "InstallLocation"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "InstallLocation" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "UninstallString"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "UninstallString" "$R0"
  ReadRegStr $R0 HKCU "${DVA_STASH_KEY}" "MainBinaryName"
  WriteRegStr HKCU "${DVA_SHARED_UNINST_KEY}" "MainBinaryName" "$R0"
  ReadRegDWORD $R0 HKCU "${DVA_STASH_KEY}" "EstimatedSize"
  WriteRegDWORD HKCU "${DVA_SHARED_UNINST_KEY}" "EstimatedSize" $R0
  ReadRegDWORD $R0 HKCU "${DVA_STASH_KEY}" "NoModify"
  WriteRegDWORD HKCU "${DVA_SHARED_UNINST_KEY}" "NoModify" $R0
  ReadRegDWORD $R0 HKCU "${DVA_STASH_KEY}" "NoRepair"
  WriteRegDWORD HKCU "${DVA_SHARED_UNINST_KEY}" "NoRepair" $R0
  DeleteRegKey HKCU "${DVA_STASH_KEY}"

dva_restore_done:
!macroend

Function DvaStashSharedEntry
  !insertmacro DVA_STASH_SHARED_ENTRY_BODY
FunctionEnd

Function un.DvaStashSharedEntry
  !insertmacro DVA_STASH_SHARED_ENTRY_BODY
FunctionEnd

Function DvaRestoreStash
  !insertmacro DVA_RESTORE_STASH_BODY
FunctionEnd

Function un.DvaRestoreStash
  !insertmacro DVA_RESTORE_STASH_BODY
FunctionEnd
