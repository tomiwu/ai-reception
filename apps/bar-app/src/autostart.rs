//! Start with Windows: the HKCU Run value of `auto-launch` (no admin rights).

use auto_launch::{AutoLaunch, WindowsEnableMode};
use bar_app_core::autostart::{RUN_VALUE_NAME, windows_run_value};

pub struct Autostart(AutoLaunch);

impl Autostart {
    pub fn for_this_exe() -> Result<Self, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe = exe.to_str().ok_or("exe path is not UTF-8")?;
        Ok(Self(AutoLaunch::new(
            RUN_VALUE_NAME,
            &windows_run_value(exe),
            WindowsEnableMode::CurrentUser,
            &[] as &[&str],
        )))
    }

    pub fn is_enabled(&self) -> Result<bool, String> {
        self.0.is_enabled().map_err(|e| e.to_string())
    }

    pub fn set_enabled(&self, on: bool) -> Result<(), String> {
        let result = if on {
            self.0.enable()
        } else {
            self.0.disable()
        };
        result.map_err(|e| e.to_string())
    }
}
