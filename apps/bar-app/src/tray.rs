//! System tray (Windows).

#[derive(Debug, Clone)]
pub enum TrayAction {
    Open,
    TestAlert,
    Mute15,
    ToggleAutostart(bool),
    Quit,
}

#[cfg(windows)]
mod win {
    use bar_app_core::TrayStatus;
    use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, TrayIconBuilder};

    use super::TrayAction;

    const ID_OPEN: &str = "open";
    const ID_TEST: &str = "test-alert";
    const ID_MUTE: &str = "mute-15";
    const ID_AUTOSTART: &str = "autostart";
    const ID_QUIT: &str = "quit";

    pub struct TrayController {
        _tray: tray_icon::TrayIcon,
        autostart_item: CheckMenuItem,
        action_tx: std::sync::mpsc::Sender<TrayAction>,
    }

    impl TrayController {
        pub fn install(
            action_tx: std::sync::mpsc::Sender<TrayAction>,
            autostart_checked: bool,
        ) -> Result<Self, String> {
            let open = MenuItem::with_id(ID_OPEN, "Open", true, None);
            let test = MenuItem::with_id(ID_TEST, "Test alert", true, None);
            let mute = MenuItem::with_id(ID_MUTE, "Mute for 15 min", true, None);
            let autostart = CheckMenuItem::with_id(
                ID_AUTOSTART,
                "Start with Windows",
                true,
                autostart_checked,
                None,
            );
            let quit = MenuItem::with_id(ID_QUIT, "Quit", true, None);
            let menu = Menu::new();
            let _ = menu.append_items(&[
                &open,
                &test,
                &mute,
                &PredefinedMenuItem::separator(),
                &autostart,
                &PredefinedMenuItem::separator(),
                &quit,
            ]);

            let icon = status_icon(TrayStatus::Disconnected);
            let tray = TrayIconBuilder::new()
                .with_menu(Box::new(menu))
                .with_tooltip("ai-reception bar app")
                .with_icon(icon)
                .build()
                .map_err(|e| e.to_string())?;

            Ok(Self {
                _tray: tray,
                autostart_item: autostart,
                action_tx,
            })
        }

        pub fn set_status(&self, status: TrayStatus) {
            let _ = self._tray.set_icon(Some(status_icon(status)));
        }

        pub fn set_autostart_checked(&self, on: bool) {
            self.autostart_item.set_checked(on);
        }

        pub fn poll_events(&self) {
            while let Ok(event) = MenuEvent::receiver().try_recv() {
                let id = event.id().0.as_str();
                let action = match id {
                    ID_OPEN => Some(TrayAction::Open),
                    ID_TEST => Some(TrayAction::TestAlert),
                    ID_MUTE => Some(TrayAction::Mute15),
                    ID_QUIT => Some(TrayAction::Quit),
                    ID_AUTOSTART => Some(TrayAction::ToggleAutostart(
                        !self.autostart_item.is_checked(),
                    )),
                    _ => None,
                };
                if let Some(action) = action {
                    let _ = self.action_tx.send(action);
                }
            }
        }
    }

    fn status_icon(status: TrayStatus) -> Icon {
        let (r, g, b) = match status {
            TrayStatus::Connected => (40, 180, 80),
            TrayStatus::Disconnected => (120, 120, 120),
            TrayStatus::Alert => (220, 50, 50),
        };
        Icon::from_rgba(solid_rgba(16, 16, r, g, b), 16, 16).expect("tray icon")
    }

    fn solid_rgba(width: u32, height: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
        let mut pixels = Vec::with_capacity((width * height * 4) as usize);
        for _ in 0..(width * height) {
            pixels.extend_from_slice(&[r, g, b, 255]);
        }
        pixels
    }
}

#[cfg(windows)]
pub use win::TrayController;

#[cfg(not(windows))]
pub struct TrayController;

#[cfg(not(windows))]
impl TrayController {
    pub fn install(
        _action_tx: std::sync::mpsc::Sender<TrayAction>,
        _autostart_checked: bool,
    ) -> Result<Self, String> {
        Ok(Self)
    }

    pub fn set_status(&self, _status: TrayStatus) {}

    pub fn set_autostart_checked(&self, _on: bool) {}

    pub fn poll_events(&self) {}
}
