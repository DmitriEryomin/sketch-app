use block2::RcBlock;
use objc2::{
    rc::{Retained, Weak},
    runtime::AnyObject,
};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventSubtype, NSEventType, NSPointingDeviceType, NSWindow};
use serde::Serialize;
use std::{
    cell::{Cell, RefCell},
    mem::MaybeUninit,
    ptr::NonNull,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, WebviewWindow};

thread_local! {
    static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

#[derive(Clone, Copy, Serialize)]
struct PressureSample {
    phase: &'static str,
    time: f64,
    pressure: f32,
    eraser: bool,
}

fn event_epoch_ms(event: &NSEvent) -> Option<f64> {
    let mut uptime = MaybeUninit::<libc::timespec>::uninit();
    // AppKit and WebKit use the uptime clock for input event timestamps.
    if unsafe { libc::clock_gettime(libc::CLOCK_UPTIME_RAW, uptime.as_mut_ptr()) } != 0 {
        return None;
    }
    let uptime = unsafe { uptime.assume_init() };
    let wall_time = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs_f64();
    let elapsed = uptime.tv_sec as f64 + uptime.tv_nsec as f64 / 1e9 - event.timestamp();
    Some((wall_time - elapsed) * 1000.0)
}

pub fn install(webview: WebviewWindow) -> tauri::Result<bool> {
    if MONITOR.with(|slot| slot.borrow().is_some()) {
        return Ok(true);
    }
    // The caller runs this on AppKit's main thread. Tauri owns the NSWindow.
    let window = unsafe { &*webview.ns_window()?.cast::<NSWindow>() };
    let window = Weak::new(window);
    let active = Cell::new(false);
    let active_tablet = Cell::new(None);
    let eraser_device = Cell::new(None);
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| {
        // AppKit supplies a live event and expects the same pointer to continue
        // normal dispatch. Only the canvas uses the samples we emit.
        let input = unsafe { event.as_ref() };
        let kind = input.r#type();
        let phase = match kind {
            NSEventType::LeftMouseDown => "down",
            NSEventType::LeftMouseDragged | NSEventType::TabletPoint => "move",
            NSEventType::LeftMouseUp => "up",
            NSEventType::TabletProximity => {
                if input.pointingDeviceType() == NSPointingDeviceType::Eraser {
                    eraser_device.set(input.isEnteringProximity().then(|| input.deviceID()));
                }
                return event.as_ptr();
            }
            _ => return event.as_ptr(),
        };

        let Some(window) = window.load() else {
            return event.as_ptr();
        };
        let number = input.windowNumber();
        let standalone = kind == NSEventType::TabletPoint;
        if number != window.windowNumber() && !(standalone && number == 0 && active.get()) {
            return event.as_ptr();
        }
        let tablet = standalone || input.subtype() == NSEventSubtype::TabletPoint;
        let device = tablet.then(|| input.deviceID());
        if phase == "down" {
            active.set(true);
            active_tablet.set(device);
        } else if !active.get() || (standalone && active_tablet.get() != device) {
            return event.as_ptr();
        } else if phase == "up" {
            active.set(false);
            active_tablet.set(None);
            return event.as_ptr();
        } else if device.is_some() {
            active_tablet.set(device);
        }

        if !tablet {
            return event.as_ptr();
        }
        let pressure = input.pressure();
        if let Some(time) = event_epoch_ms(input).filter(|time| time.is_finite() && pressure.is_finite()) {
            let _ = webview.emit("canvas-pressure", PressureSample {
                phase,
                time,
                pressure: pressure.clamp(0.0, 1.0),
                eraser: device.is_some() && device == eraser_device.get(),
            });
        }
        event.as_ptr()
    });
    let mask = NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseUp
        | NSEventMask::LeftMouseDragged
        | NSEventMask::TabletPoint
        | NSEventMask::TabletProximity;
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) };
    let installed = monitor.is_some();
    MONITOR.with(|slot| *slot.borrow_mut() = monitor);
    Ok(installed)
}

pub fn uninstall() {
    MONITOR.with(|slot| {
        if let Some(monitor) = slot.borrow_mut().take() {
            // This token came from addLocalMonitor, and exit is on the main thread.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
    });
}
