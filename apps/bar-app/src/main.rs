#![windows_subsystem = "windows"]

struct BarApp;

impl eframe::App for BarApp {
    fn ui(&mut self, ui: &mut eframe::egui::Ui, _frame: &mut eframe::Frame) {
        ui.heading("Bar app: not connected");
    }
}

fn main() -> eframe::Result<()> {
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
