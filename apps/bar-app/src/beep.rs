//! Alert beep with rodio (Windows only).

use rodio::source::{SineWave, Source};
use rodio::{DeviceSinkBuilder, Player};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const TONE_HZ: f32 = 880.0;
const PULSE_MS: u64 = 300;
const PULSE_GAP_MS: u64 = 150;
const REPEATS: u32 = 2;

enum BeepCmd {
    Play(f32),
    Stop,
    Quit,
}

pub struct Beeper {
    tx: Sender<BeepCmd>,
    join: Option<JoinHandle<()>>,
}

impl Beeper {
    pub fn open() -> Self {
        let (tx, rx) = mpsc::channel();
        let join = thread::spawn(move || run_beep_thread(rx));
        Self {
            tx,
            join: Some(join),
        }
    }

    pub fn play(&self, volume: f32) {
        let _ = self.tx.send(BeepCmd::Play(volume));
    }

    pub fn stop(&self) {
        let _ = self.tx.send(BeepCmd::Stop);
    }
}

impl Drop for Beeper {
    fn drop(&mut self) {
        let _ = self.tx.send(BeepCmd::Quit);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn run_beep_thread(rx: Receiver<BeepCmd>) {
    let Ok(handle) = DeviceSinkBuilder::open_default_sink() else {
        // The window still works. `Beeper` ignores the closed channel.
        eprintln!("bar-app: no audio output device");
        return;
    };
    let player = Player::connect_new(handle.mixer());
    let pulse = Duration::from_millis(PULSE_MS);
    let gap = Duration::from_millis(PULSE_GAP_MS);
    while let Ok(cmd) = rx.recv() {
        match cmd {
            BeepCmd::Quit => break,
            BeepCmd::Stop => player.stop(),
            BeepCmd::Play(volume) => {
                player.stop();
                let vol = volume.clamp(0.0, 1.0);
                for i in 0..REPEATS {
                    let silence = if i == 0 { Duration::ZERO } else { gap };
                    let wave = SineWave::new(TONE_HZ)
                        .take_duration(pulse)
                        .amplify(vol)
                        .delay(silence);
                    player.append(wave);
                }
            }
        }
    }
    player.stop();
}
