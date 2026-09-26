//
//  AppDelegate.swift
//  Retab
//
//  Invisible background agent (no Dock or menu bar presence) that owns the
//  Control-Tab key interception for Safari. Settings live in the extension's
//  settings page in Safari; the only UI here is the one-time Accessibility
//  prompt.
//

import Cocoa
import os
import ServiceManagement

let retabLog = Logger(subsystem: "com.aswin.Retab", category: "app")

@main
final class AppDelegate: NSObject, NSApplicationDelegate {

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.prohibited)
        app.run()
    }

    private let interceptor = KeyInterceptor()
    private var trustTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        registerLoginItem()
        startInterceptorWhenTrusted(prompt: true)
    }

    private func registerLoginItem() {
        guard !UserDefaults.standard.bool(forKey: "loginItemRegistered") else { return }
        do {
            try SMAppService.mainApp.register()
            UserDefaults.standard.set(true, forKey: "loginItemRegistered")
        } catch {
            retabLog.error("login item registration failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func startInterceptorWhenTrusted(prompt: Bool) {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(options)
        if trustTimer == nil { retabLog.notice("accessibility trusted = \(trusted, privacy: .public)") }
        if trusted, interceptor.start() {
            trustTimer?.invalidate()
            trustTimer = nil
            return
        }
        guard trustTimer == nil else { return }
        trustTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.startInterceptorWhenTrusted(prompt: false) }
        }
    }
}
