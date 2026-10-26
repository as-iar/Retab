//
//  RetabHost.swift
//  Native messaging host for the Chromium (Helium) build of the extension.
//
//  Chromium starts one of these per profile when the background script calls
//  connectNative, and keeps it for as long as the port is open. Unlike Safari,
//  a host may write to the extension at any time, so the Retab app's key
//  commands (Darwin notifications) are forwarded straight down stdout. Messages
//  from the extension ("got", "set-enabled", diagnostics) arrive on stdin and
//  are handled like SafariWebExtensionHandler handles them.
//

import Foundation
import os.log

let prefix = "com.aswin.Retab."
let commands = ["start.next", "start.prev", "step.next", "step.prev", "commit", "cancel"]
let log = OSLog(subsystem: "com.aswin.Retab", category: "chromium-host")
let out = FileHandle.standardOutput
let outLock = NSLock()

// Native messaging framing: 32-bit native-endian length, then UTF-8 JSON.
func write(_ body: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
    var length = UInt32(data.count)
    outLock.lock()
    out.write(Data(bytes: &length, count: 4) + data)
    outLock.unlock()
}

func post(_ name: String) {
    CFNotificationCenterPostNotification(
        CFNotificationCenterGetDarwinNotifyCenter(),
        CFNotificationName((prefix + name) as CFString), nil, nil, true)
}

func read(_ count: Int) -> Data? {
    let data = FileHandle.standardInput.readData(ofLength: count)
    return data.count == count ? data : nil
}

let center = CFNotificationCenterGetDarwinNotifyCenter()
for command in commands {
    CFNotificationCenterAddObserver(center, nil, { _, _, name, _, _ in
        guard let name = name?.rawValue as String? else { return }
        write(["cmd": String(name.dropFirst((prefix + "chromium.cmd.").count))])
    }, (prefix + "chromium.cmd." + command) as CFString, nil, .deliverImmediately)
}

Thread {
    while let header = read(4) {
        let length = header.withUnsafeBytes { $0.load(as: UInt32.self) }
        guard length < 1 << 20, let data = read(Int(length)),
              let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { break }
        switch body["event"] as? String ?? "" {
        case "got":
            post("ack")
        case "set-enabled":
            post((body["enabled"] as? Bool ?? true) ? "enabled" : "disabled")
        case let event:
            // Event name only: the log is readable by anything on the Mac.
            os_log(.default, log: log, "Retab extension: %{public}@", event)
        }
    }
    // The browser closed the port (or the profile went away).
    exit(0)
}.start()

CFRunLoopRun()
