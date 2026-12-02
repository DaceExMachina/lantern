// Checks canSee (app/Seen.swift) against this Mac's own displays; test/seen.test.js builds and runs it. Opens no window.
import AppKit

var failed = false
func expect(_ ok: Bool, _ what: String) { print(ok ? "ok   \(what)" : "FAIL \(what)"); if !ok { failed = true } }
let id = { (s: NSScreen) in s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID ?? 0 }
let awake = NSScreen.screens.filter { CGDisplayIsAsleep(id($0)) == 0 }

expect(!canSee(nil, lidShut: false), "a window on no screen can't be seen")
print("lid \(lidIsShut() ? "shut" : "open")")
if let builtIn = awake.first(where: { CGDisplayIsBuiltin(id($0)) != 0 }) {
    expect(canSee(builtIn, lidShut: false), "the built-in display with the lid open can be seen")
    expect(!canSee(builtIn, lidShut: true), "the built-in display with the lid shut can't be seen")
} else { print("skip: no awake built-in display") }
if let external = awake.first(where: { CGDisplayIsBuiltin(id($0)) == 0 }) {
    expect(canSee(external, lidShut: true), "another display stays seen with the lid shut")
} else { print("skip: no other display") }
exit(failed ? 1 : 0)
