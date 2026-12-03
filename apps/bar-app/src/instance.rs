//! One running copy on Windows. A second start wakes the first window.

#[cfg(windows)]
mod win {
    use std::ptr;
    use std::sync::mpsc::{self, Receiver};
    use std::thread;

    use single_instance::SingleInstance;
    use widestring::WideCString;
    use winapi::shared::minwindef::FALSE;
    use winapi::um::errhandlingapi::GetLastError;
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::synchapi::{CreateEventW, OpenEventW, SetEvent, WaitForSingleObject};
    use winapi::um::winbase::WAIT_OBJECT_0;
    use winapi::um::winnt::SYNCHRONIZE;

    const MUTEX_NAME: &str = "ai-reception-bar-app-single";
    const SHOW_EVENT: &str = "Local\\ai-reception-bar-app-show";

    pub struct PrimaryInstance {
        _single: SingleInstance,
        show_rx: Receiver<()>,
    }

    impl PrimaryInstance {
        pub fn acquire() -> Result<Self, String> {
            let single = SingleInstance::new(MUTEX_NAME).map_err(|e| e.to_string())?;
            if !single.is_single() {
                wake_first()?;
                return Err("second instance".to_string());
            }
            let (show_tx, show_rx) = mpsc::channel();
            thread::spawn(move || listen_show(show_tx));
            Ok(Self {
                _single: single,
                show_rx,
            })
        }

        pub fn poll_show(&self) -> Option<()> {
            self.show_rx.try_recv().ok()
        }
    }

    fn listen_show(show_tx: mpsc::Sender<()>) {
        unsafe {
            let name = WideCString::from_str(SHOW_EVENT).expect("event name");
            let handle = CreateEventW(ptr::null_mut(), FALSE, FALSE, name.as_ptr());
            if handle.is_null() {
                return;
            }
            loop {
                let wait = WaitForSingleObject(handle, winapi::um::winbase::INFINITE);
                if wait == WAIT_OBJECT_0 {
                    let _ = show_tx.send(());
                }
            }
        }
    }

    fn wake_first() -> Result<(), String> {
        unsafe {
            let name = WideCString::from_str(SHOW_EVENT).map_err(|e| e.to_string())?;
            let handle = OpenEventW(
                SYNCHRONIZE | winapi::um::winnt::EVENT_MODIFY_STATE,
                FALSE,
                name.as_ptr(),
            );
            if handle.is_null() {
                return Err(format!("open event failed: {}", GetLastError()));
            }
            let ok = SetEvent(handle);
            CloseHandle(handle);
            if ok == 0 {
                return Err(format!("set event failed: {}", GetLastError()));
            }
            Ok(())
        }
    }
}

#[cfg(windows)]
pub use win::PrimaryInstance;

#[cfg(not(windows))]
pub struct PrimaryInstance;

#[cfg(not(windows))]
impl PrimaryInstance {
    pub fn acquire() -> Result<Self, String> {
        Ok(Self)
    }

    pub fn poll_show(&self) -> Option<()> {
        None
    }
}
