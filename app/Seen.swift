// Whether anyone could see Lantern's window, for App.checkSeen (main.swift).
import AppKit
import IOKit

/// Whether a window on `screen` can be seen: not on no screen, not with its display asleep, and not on the built-in display
/// with the lid shut (a Mac kept awake with `pmset disablesleep` runs on with the lid closed).
func canSee(_ screen: NSScreen?, lidShut: Bool = lidIsShut()) -> Bool {
    guard let id = screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID else { return false }
    return CGDisplayIsAsleep(id) == 0 && !(lidShut && CGDisplayIsBuiltin(id) != 0)
}

func lidIsShut() -> Bool {
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    defer { IOObjectRelease(root) }
    return IORegistryEntryCreateCFProperty(root, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Bool == true
}
