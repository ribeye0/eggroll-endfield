use std::env;
use std::fs;
use std::io::ErrorKind;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::Duration;

const RESTART_ID: &str = "EGGROLL_UPDATE_RESTART_ID";
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub(super) fn install(src: &Path) -> Result<(), String> {
    if !src.is_file()
        || !src
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("Windows 更新檔必須是 .exe 檔案".into());
    }
    let name = src
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    if name.contains("setup") {
        Command::new(src)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("啟動安裝程式失敗: {e}"))?;
    } else {
        let target = env::current_exe().map_err(|e| format!("無法取得目前執行檔路徑: {e}"))?;
        replace_and_restart(src, &mut Command::new(target))?;
        let _ = fs::remove_file(src);
    }
    Ok(())
}

fn staging_dir(target: &Path, id: u64) -> PathBuf {
    target.with_file_name(format!(".eggroll-update-{id:016x}"))
}

fn replace_and_restart(src: &Path, restart: &mut Command) -> Result<Child, String> {
    let target = PathBuf::from(restart.get_program());
    // Stage beside the executable so both renames stay on the same volume,
    // even when the download directory is on a different drive.
    let id = rand::random::<u64>();
    let dir = staging_dir(&target, id);
    fs::create_dir(&dir).map_err(|e| format!("無法在程式目錄建立更新暫存資料夾: {e}"))?;
    let staged = dir.join("new.exe");
    let backup = dir.join("previous.exe");

    // Windows permits renaming a running image, but may lock it against deletion
    // until exit. Keep the original available for rollback until spawn succeeds.
    let result = (|| {
        fs::copy(src, &staged).map_err(|e| format!("複製更新檔失敗: {e}"))?;
        fs::rename(&target, &backup).map_err(|e| format!("備份目前版本失敗: {e}"))?;
        let launch = fs::rename(&staged, &target).and_then(|_| {
            restart
                .env(RESTART_ID, id.to_string())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
        });
        match launch {
            Ok(child) => Ok(child),
            Err(e) => {
                fs::rename(&backup, &target).map_err(|restore| {
                    format!(
                        "更新失敗: {e}，還原失敗: {restore}，原始檔案位於 {}",
                        backup.display()
                    )
                })?;
                Err(format!("無法安裝或啟動新版，已還原原始檔案: {e}"))
            }
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staged);
        let _ = fs::remove_dir(&dir);
    }
    result
}

pub(super) fn finish_restart() {
    let Some(id) = env::var(RESTART_ID)
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return;
    };
    let Ok(target) = env::current_exe() else {
        return;
    };
    let dir = staging_dir(&target, id);
    let backup = dir.join("previous.exe");
    for _ in 0..50 {
        match fs::remove_file(&backup) {
            Ok(()) => break,
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    let _ = fs::remove_dir(dir);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::process::Stdio;

    fn test_dir() -> PathBuf {
        let dir = env::temp_dir().join(format!("EggRoll 測試 & (100%) {}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn portable_restart() {
        // Run copies of this test binary as the old and new processes. The
        // original holds its executable open until the parent releases stdin.
        const MODE: &str = "EGGROLL_TEST_PROCESS";
        let exe = env::current_exe().unwrap();
        match env::var(MODE).as_deref() {
            Ok("old") => {
                std::io::stdin().read_exact(&mut [0]).unwrap();
                return;
            }
            Ok("new") => {
                finish_restart();
                fs::write(exe.with_extension("started"), b"ok").unwrap();
                return;
            }
            _ => {}
        }
        let dir = test_dir();
        let target = dir.join("終末地 & EggRoll %PATH% (1).exe");
        fs::copy(&exe, &target).unwrap();
        let process = |mode: &str| {
            let mut cmd = Command::new(&target);
            cmd.args(["--exact", "windows_update::tests::portable_restart"])
                .env(MODE, mode)
                .stdout(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            cmd
        };
        let mut old = process("old").stdin(Stdio::piped()).spawn().unwrap();
        let mut new = replace_and_restart(&exe, &mut process("new")).unwrap();
        old.stdin.take().unwrap().write_all(&[1]).unwrap();
        assert!(old.wait().unwrap().success());
        assert!(new.wait().unwrap().success());
        let marker = target.with_extension("started");
        assert_eq!(fs::read(&marker).unwrap(), b"ok");
        fs::remove_file(marker).unwrap();
        fs::remove_file(target).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn restores_original_when_new_executable_cannot_start() {
        let dir = test_dir();
        let target = dir.join("original.exe");
        let download = dir.join("invalid.exe");
        fs::write(&target, b"original").unwrap();
        fs::write(&download, b"invalid executable").unwrap();
        let error = replace_and_restart(&download, &mut Command::new(&target)).unwrap_err();
        assert!(error.contains("已還原"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), b"original");
        fs::remove_file(download).unwrap();
        fs::remove_file(target).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
