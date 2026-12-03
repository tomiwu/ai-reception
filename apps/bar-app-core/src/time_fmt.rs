//! ISO-8601 UTC times for feedback and wait labels (no I/O).

/// Milliseconds since the Unix epoch to `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn unix_ms_to_iso(unix_ms: u64) -> String {
    let total_secs = unix_ms / 1000;
    let millis = unix_ms % 1000;
    let secs = total_secs % 60;
    let total_mins = total_secs / 60;
    let mins = total_mins % 60;
    let total_hours = total_mins / 60;
    let hours = total_hours % 24;
    let day_number = total_hours / 24;
    let (year, month, day) = civil_from_days(day_number as i64);
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{mins:02}:{secs:02}.{millis:03}Z")
}

/// Parses `YYYY-MM-DDTHH:MM:SS` or `...SS.mmmZ` in UTC. Returns Unix milliseconds.
pub fn iso_to_unix_ms(iso: &str) -> Option<u64> {
    let iso = iso.strip_suffix('Z')?;
    let (date, time) = iso.split_once('T')?;
    let (year, month, day) = parse_date(date)?;
    let (hour, min, sec, millis) = parse_time(time)?;
    let days = days_from_civil(year, month, day)?;
    let secs = days * 86_400 + u64::from(hour) * 3600 + u64::from(min) * 60 + u64::from(sec);
    secs.checked_mul(1000)?.checked_add(u64::from(millis))
}

/// `M:SS` or `H:MM:SS` from `started_at` ISO and current Unix ms.
pub fn wait_duration_label(started_at: &str, now_ms: u64) -> String {
    let Some(start) = iso_to_unix_ms(started_at) else {
        return "0:00".to_string();
    };
    let elapsed_secs = now_ms.saturating_sub(start) / 1000;
    format_elapsed(elapsed_secs)
}

fn format_elapsed(total_secs: u64) -> String {
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let secs = total_secs % 60;
    if hours > 0 {
        format!("{hours}:{mins:02}:{secs:02}")
    } else {
        format!("{mins}:{secs:02}")
    }
}

fn parse_date(date: &str) -> Option<(i32, u32, u32)> {
    let mut parts = date.split('-');
    let year: i32 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((year, month, day))
}

fn parse_time(time: &str) -> Option<(u32, u32, u32, u32)> {
    let (base, frac) = time.split_once('.').unwrap_or((time, ""));
    if !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let millis: u32 = format!("{:0<3}", frac.get(..3).unwrap_or(frac))
        .parse()
        .ok()?;
    let mut parts = base.split(':');
    let hour: u32 = parts.next()?.parse().ok()?;
    let min: u32 = parts.next()?.parse().ok()?;
    let sec: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    Some((hour, min, sec, millis))
}

/// Howard Hinnant days from civil date (1970-01-01 = day 0).
fn days_from_civil(year: i32, month: u32, day: u32) -> Option<u64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut y = i64::from(year);
    y -= i64::from(u32::from(month <= 2));
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = (y - era * 400) as u32;
    let m_adj = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + i64::from(doe) - 719468;
    u64::try_from(days).ok()
}

fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = (z - era * 146097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut y = i32::try_from(yoe as i64 + era * 400).unwrap_or(i32::MAX);
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_iso_and_wait_label() {
        let iso = "2026-01-15T10:00:00.000Z";
        let ms = iso_to_unix_ms(iso).expect("parse");
        assert_eq!(unix_ms_to_iso(ms), iso);
        let later = ms + 42_000;
        assert_eq!(wait_duration_label(iso, later), "0:42");
        assert_eq!(wait_duration_label(iso, ms + 3_661_000), "1:01:01");
    }

    #[test]
    fn accepts_iso_without_fraction() {
        assert!(iso_to_unix_ms("2026-01-15T10:00:00Z").is_some());
    }

    #[test]
    fn rejects_bad_times_without_a_panic() {
        assert_eq!(
            iso_to_unix_ms("2026-01-15T10:00:00.5Z"),
            Some(1_768_471_200_500)
        );
        assert_eq!(iso_to_unix_ms("2026-01-15T10:00:00.ab€Z"), None);
        assert_eq!(iso_to_unix_ms("2026-01-15T24:00:00Z"), None);
        assert_eq!(iso_to_unix_ms("2147483647-12-31T23:59:59.999Z"), None);
        assert_eq!(wait_duration_label("2026-01-15T10:00:00.€Z", 0), "0:00");
    }
}
