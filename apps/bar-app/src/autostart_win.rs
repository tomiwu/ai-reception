//! Windows autostart via `auto-launch` (HKCU Run).

#[cfg(windows)]
mod win {
    use std::path::PathBuf;

    use auto_launch::{AutoLaunch, WindowsEnableMode};
    use bar_app_core::autostart::RUN_VALUE_NAME;

    pub struct Autostart {
        inner: AutoLaunch,
    }

    impl Autostart {
        pub fn new(exe_path: PathBuf) -> Result<Self, String> {
            let path = exe_path
                .to_str()
                .ok_or_else(|| "exe path is not UTF-8".to_string())?
                .to_string();
            let inner = AutoLaunch::new(
                RUN_VALUE_NAME,
                &path,
                WindowsEnableMode::CurrentUser,
                &[] as &[&str],
            );
            Ok(Self { inner })
        }

        pub fn is_enabled(&self) -> Result<bool, String> {
            self.inner.is_enabled().map_err(|e| e.to_string())
        }

        pub fn set_enabled(&self, on: bool) -> Result<(), String> {
            if on {
                self.inner.enable().map_err(|e| e.to_string())
            } else {
                self.inner.disable().map_err(|e| e.to_string())
            }
        }
    }
}

#[cfg(windows)]
pub use win::Autostart;

#[cfg(not(windows))]
pub struct Autostart;

#[cfg(not(windows))]
impl Autostart {
    pub fn new(_exe_path: std::path::PathBuf) -> Result<Self, String> {
        Ok(Self)
    }

    pub fn is_enabled(&self) -> Result<bool, String> {
        Ok(false)
    }

    pub fn set_enabled(&self, _on: bool) -> Result<(), String> {
        Ok(())
    }
}
