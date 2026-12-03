//! The tray icon and its menu.

use bar_app_core::TrayStatus;
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

const ICON_SIZE: u32 = 16;
const ID_OPEN: &str = "open";
const ID_TEST: &str = "test-alert";
const ID_MUTE: &str = "mute-15";
const ID_AUTOSTART: &str = "autostart";
const ID_QUIT: &str = "quit";

pub enum TrayAction {
    Open,
    TestAlert,
    Mute15,
    SetAutostart(bool),
    Quit,
}

pub struct TrayController {
    icon: TrayIcon,
    autostart_item: CheckMenuItem,
}

impl TrayController {
    pub fn install(autostart_checked: bool) -> Result<Self, String> {
        let autostart_item = CheckMenuItem::with_id(
            ID_AUTOSTART,
            "Start with Windows",
            true,
            autostart_checked,
            None,
        );
        let menu = Menu::new();
        menu.append_items(&[
            &MenuItem::with_id(ID_OPEN, "Open", true, None),
            &MenuItem::with_id(ID_TEST, "Test alert", true, None),
            &MenuItem::with_id(ID_MUTE, "Mute for 15 min", true, None),
            &PredefinedMenuItem::separator(),
            &autostart_item,
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id(ID_QUIT, "Quit", true, None),
        ])
        .map_err(|e| e.to_string())?;
        let icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("ai-reception bar app")
            .with_icon(status_icon(TrayStatus::Disconnected))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            icon,
            autostart_item,
        })
    }

    pub fn set_status(&self, status: TrayStatus) {
        let _ = self.icon.set_icon(Some(status_icon(status)));
    }

    pub fn set_autostart_checked(&self, on: bool) {
        self.autostart_item.set_checked(on);
    }

    pub fn poll_actions(&self) -> Vec<TrayAction> {
        MenuEvent::receiver()
            .try_iter()
            .filter_map(|event| match event.id().0.as_str() {
                ID_OPEN => Some(TrayAction::Open),
                ID_TEST => Some(TrayAction::TestAlert),
                ID_MUTE => Some(TrayAction::Mute15),
                // The menu changes the check box before it sends the event.
                ID_AUTOSTART => Some(TrayAction::SetAutostart(self.autostart_item.is_checked())),
                ID_QUIT => Some(TrayAction::Quit),
                _ => None,
            })
            .collect()
    }
}

/// A square in one color: green (connected), grey (not connected) or red (alert).
fn status_icon(status: TrayStatus) -> Icon {
    let rgba = match status {
        TrayStatus::Connected => [40, 180, 80, 255],
        TrayStatus::Disconnected => [120, 120, 120, 255],
        TrayStatus::Alert => [220, 50, 50, 255],
    };
    let pixels = rgba.repeat((ICON_SIZE * ICON_SIZE) as usize);
    Icon::from_rgba(pixels, ICON_SIZE, ICON_SIZE).expect("tray icon size")
}
