#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
#[allow(unused_imports)]
mod future_deps {
    pub use auto_launch::AutoLaunch;
    pub use rodio::source::SineWave;
    pub use single_instance::SingleInstance;
    pub use tray_icon::TrayIconBuilder;
}

struct BarApp;

impl eframe::App for BarApp {
    fn ui(&mut self, ui: &mut eframe::egui::Ui, _frame: &mut eframe::Frame) {
        ui.heading("Bar app: not connected");
    }
}

fn main() -> eframe::Result<()> {
    let _core_placeholder = std::any::type_name::<bar_app_core::BarAppConfig>();
    let options = eframe::NativeOptions {
        viewport: eframe::egui::ViewportBuilder::default().with_inner_size([480.0, 120.0]),
        ..Default::default()
    };
    eframe::run_native(
        "ai-reception bar app",
        options,
        Box::new(|_cc| Ok(Box::new(BarApp))),
    )
}
