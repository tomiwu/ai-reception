//! One running copy. A second start shows the window of the first copy and exits.

use std::ptr;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

use single_instance::SingleInstance;
use widestring::WideCString;
use winapi::shared::minwindef::FALSE;
use winapi::um::handleapi::CloseHandle;
use winapi::um::synchapi::{CreateEventW, OpenEventW, SetEvent, WaitForSingleObject};
use winapi::um::winbase::{INFINITE, WAIT_OBJECT_0};
use winapi::um::winnt::EVENT_MODIFY_STATE;

const MUTEX_NAME: &str = "ai-reception-bar-app-single";
const SHOW_EVENT: &str = "Local\\ai-reception-bar-app-show";

pub struct PrimaryInstance {
    _single: SingleInstance,
    show_rx: Receiver<()>,
}

impl PrimaryInstance {
    /// `None`: another copy runs. This call tells it to show its window.
    pub fn acquire() -> Result<Option<Self>, String> {
        let single = SingleInstance::new(MUTEX_NAME).map_err(|e| e.to_string())?;
        if !single.is_single() {
            wake_first();
            return Ok(None);
        }
        let (show_tx, show_rx) = mpsc::channel();
        thread::spawn(move || listen_show(&show_tx));
        Ok(Some(Self {
            _single: single,
            show_rx,
        }))
    }

    /// True when a second start asked for the window since the last call.
    pub fn show_requested(&self) -> bool {
        self.show_rx.try_iter().count() > 0
    }
}

fn listen_show(show_tx: &Sender<()>) {
    let Ok(name) = WideCString::from_str(SHOW_EVENT) else {
        return;
    };
    // SAFETY: `name` is a valid wide C string. The handle stays open for the life of the process.
    unsafe {
        let handle = CreateEventW(ptr::null_mut(), FALSE, FALSE, name.as_ptr());
        if handle.is_null() {
            return;
        }
        while WaitForSingleObject(handle, INFINITE) == WAIT_OBJECT_0 {
            if show_tx.send(()).is_err() {
                return;
            }
        }
    }
}

/// Best effort: if the first copy has no event yet, the second copy exits all the same.
fn wake_first() {
    let Ok(name) = WideCString::from_str(SHOW_EVENT) else {
        return;
    };
    // SAFETY: `name` is a valid wide C string. The code closes the handle that it opens.
    unsafe {
        let handle = OpenEventW(EVENT_MODIFY_STATE, FALSE, name.as_ptr());
        if !handle.is_null() {
            SetEvent(handle);
            CloseHandle(handle);
        }
    }
}
