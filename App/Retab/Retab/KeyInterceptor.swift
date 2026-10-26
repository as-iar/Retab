//
//  KeyInterceptor.swift
//  Retab
//
//  Safari consumes Control-Tab for "Show Next Tab" before web content ever sees
//  it, so a system event tap takes the keystroke while Safari is frontmost and
//  turns it into start / step / commit / cancel commands for the extension,
//  posted as Darwin notifications that the extension's native handler relays.
//  Helium (Chromium) does the same with Control-Tab; its commands go under a
//  separate name so the Safari extension never acts on them, and vice versa.
//

import Cocoa
import os
import Carbon.HIToolbox

final class KeyInterceptor {

    static let safariBundleIdentifiers: Set<String> = [
        "com.apple.Safari",
        "com.apple.SafariTechnologyPreview",
    ]
    static let chromiumBundleIdentifiers: Set<String> = [
        "net.imput.helium",
    ]

    private var frontIsChromium = false

    private(set) var isRunning = false

    private var tap: CFMachPort?
    private var sessionActive = false

    // The extension acknowledges each "start" through its native handler. If
    // that doesn't arrive, Control-Tab goes back to Safari for a while so tab
    // switching never goes dead.
    private static let ackTimeout: TimeInterval = 0.6
    private static let fallbackDuration: TimeInterval = 5
    private static let replayMarker: Int64 = 0x5245_5441_42 // "RETAB"
    private var lastAck = Date.distantPast
    private var fallbackUntil = Date.distantPast

    // Toggled from the extension's settings page (shared by both browsers).
    private var enabled = UserDefaults.standard.object(forKey: "enabled") as? Bool ?? true {
        didSet { UserDefaults.standard.set(enabled, forKey: "enabled") }
    }

    init() {
        let observer = Unmanaged.passUnretained(self).toOpaque()
        for name in ["ack", "enabled", "disabled"] {
            CFNotificationCenterAddObserver(
                CFNotificationCenterGetDarwinNotifyCenter(), observer,
                { _, observer, name, _, _ in
                    guard let observer, let name = name?.rawValue as String? else { return }
                    let interceptor = Unmanaged<KeyInterceptor>.fromOpaque(observer).takeUnretainedValue()
                    DispatchQueue.main.async { MainActor.assumeIsolated { interceptor.received(name) } }
                },
                "com.aswin.Retab.\(name)" as CFString, nil, .deliverImmediately)
        }
    }

    private func received(_ name: String) {
        switch name {
        case "com.aswin.Retab.ack": lastAck = Date()
        case "com.aswin.Retab.enabled": enabled = true; fallbackUntil = .distantPast
        case "com.aswin.Retab.disabled": enabled = false
        default: break
        }
    }

    func start() -> Bool {
        if isRunning { return true }
        let mask = (1 << CGEventType.keyDown.rawValue)
            | (1 << CGEventType.keyUp.rawValue)
            | (1 << CGEventType.flagsChanged.rawValue)
        let callback: CGEventTapCallBack = { _, type, event, refcon in
            let interceptor = Unmanaged<KeyInterceptor>.fromOpaque(refcon!).takeUnretainedValue()
            return MainActor.assumeIsolated { interceptor.handle(type, event) }
        }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: CGEventMask(mask),
            callback: callback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else { return false }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.tap = tap
        isRunning = true
        retabLog.notice("key interception started")
        return true
    }

    private func handle(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
        let pass = Unmanaged.passUnretained(event)

        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return pass
        }

        if event.getIntegerValueField(.eventSourceUserData) == Self.replayMarker {
            return pass
        }

        let flags = event.flags
        let keyCode = Int(event.getIntegerValueField(.keyboardEventKeycode))
        let control = flags.contains(.maskControl)

        switch type {
        case .flagsChanged:
            if sessionActive && !control {
                sessionActive = false
                send("commit")
            }
            return pass

        case .keyDown:
            if keyCode == kVK_Tab && control
                && !flags.contains(.maskCommand) && !flags.contains(.maskAlternate) {
                guard sessionActive || shouldIntercept() else {
                    return pass
                }
                let dir = flags.contains(.maskShift) ? -1 : 1
                if sessionActive {
                    send("step", dir: dir)
                } else {
                    sessionActive = true
                    send("start", dir: dir)
                    awaitAck(dir: dir)
                }
                return nil
            }
            guard sessionActive else { return pass }
            switch keyCode {
            case kVK_Escape:
                sessionActive = false
                send("cancel")
                return nil
            case kVK_RightArrow:
                send("step", dir: 1)
                return nil
            case kVK_LeftArrow:
                send("step", dir: -1)
                return nil
            case kVK_Return:
                sessionActive = false
                send("commit")
                return nil
            default:
                return pass
            }

        case .keyUp:
            if sessionActive || (keyCode == kVK_Tab && control && shouldIntercept()) {
                if [kVK_Tab, kVK_Escape, kVK_LeftArrow, kVK_RightArrow, kVK_Return].contains(keyCode) {
                    return nil
                }
            }
            return pass

        default:
            return pass
        }
    }

    private func awaitAck(dir: Int) {
        let sent = Date()
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.ackTimeout) { [self] in
            guard lastAck < sent else { return }
            retabLog.notice("no ack from extension, handing Control-Tab back to the browser")
            fallbackUntil = Date().addingTimeInterval(Self.fallbackDuration)
            sessionActive = false
            replayControlTab(backwards: dir < 0)
        }
    }

    private func replayControlTab(backwards: Bool) {
        var flags: CGEventFlags = .maskControl
        if backwards { flags.insert(.maskShift) }
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Tab), keyDown: down) else { continue }
            event.flags = flags
            event.setIntegerValueField(.eventSourceUserData, value: Self.replayMarker)
            event.post(tap: .cghidEventTap)
        }
    }

    private func shouldIntercept() -> Bool {
        guard enabled, Date() >= fallbackUntil else { return false }
        guard let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
              Self.safariBundleIdentifiers.contains(front) || Self.chromiumBundleIdentifiers.contains(front)
        else { return false }
        frontIsChromium = Self.chromiumBundleIdentifiers.contains(front)
        return true
    }

    private func send(_ name: String, dir: Int = 1) {
        var command = name
        if name == "start" || name == "step" { command += dir < 0 ? ".prev" : ".next" }
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName("com.aswin.Retab.\(frontIsChromium ? "chromium.cmd" : "cmd").\(command)" as CFString), nil, nil, true)
        retabLog.notice("sent \(command, privacy: .public)")
    }
}
