//! Pure reconnect backoff: 1 s, 2 s, 4 s, … capped at 30 s, with jitter.

const BASE_MS: u64 = 1_000;
const MAX_MS: u64 = 30_000;
const STABLE_MS: u64 = 60_000;
const JITTER_NUM: u64 = 250;

/// Backoff step counter. Resets after a connection lasted [`STABLE_MS`] or more.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BackoffState {
    step: u32,
}

impl BackoffState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Delay before the next reconnect attempt, in milliseconds.
    pub fn delay_ms(&self, jitter_unit: u64) -> u64 {
        let shift = self.step.min(5);
        let mut delay = BASE_MS.saturating_mul(1u64 << shift);
        if delay > MAX_MS {
            delay = MAX_MS;
        }
        let jitter = jitter_unit % JITTER_NUM;
        delay.saturating_add(jitter)
    }

    /// Call when a connection attempt fails and a wait is about to start.
    pub fn on_disconnect(&self) -> BackoffState {
        BackoffState {
            step: self.step.saturating_add(1),
        }
    }

    /// Call when a connection ends. Resets the step if it stayed up long enough.
    pub fn on_connection_ended(&self, connected_for_ms: u64) -> BackoffState {
        if connected_for_ms >= STABLE_MS {
            BackoffState::default()
        } else {
            *self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delays_follow_exponential_cap() {
        let s = BackoffState::new();
        assert_eq!(s.delay_ms(0), 1_000);
        assert_eq!(s.on_disconnect().delay_ms(0), 2_000);
        assert_eq!(s.on_disconnect().on_disconnect().delay_ms(0), 4_000);
        let many = (0..10).fold(BackoffState::new(), |s, _| s.on_disconnect());
        assert_eq!(many.delay_ms(0), MAX_MS);
    }

    #[test]
    fn jitter_is_bounded() {
        let s = BackoffState::new();
        let d0 = s.delay_ms(0);
        let d1 = s.delay_ms(249);
        assert!(d1 >= d0);
        assert!(d1.saturating_sub(d0) < JITTER_NUM);
    }

    #[test]
    fn resets_after_stable_connection() {
        let progressed = BackoffState::new().on_disconnect().on_disconnect();
        let reset = progressed.on_connection_ended(STABLE_MS);
        assert_eq!(reset, BackoffState::new());
        let kept = progressed.on_connection_ended(STABLE_MS - 1);
        assert_eq!(kept, progressed);
    }
}
