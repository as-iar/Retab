//
//  SafariWebExtensionHandler.swift
//  Retab Extension
//
//  Bridge between the Retab app and the background script. Safari's WebKit
//  extension engine doesn't deliver app-initiated messages, so the background
//  script long-polls here with sendNativeMessage({event: "poll"}), and the app
//  signals key events with Darwin notifications (no payload, so each command is
//  its own notification name).
//
//  Several background pages can poll at once (one per Safari profile with the
//  extension on), and Safari can take a second to issue the next poll after a
//  reply, so each page keeps two polls ("slots") open. A command wakes only one
//  slot per page, and an idle slot only times out while its sibling is waiting,
//  so every page always has a poll here to hand key commands to. Commands sit
//  in a short sequence-numbered log and are sent as [seq, command] pairs; the
//  page drops seqs it has already run, so a poll Safari cancelled mid-wait just
//  gets the same commands again on its next poll instead of losing them.
//
//  Other messages from the background script: "got" (acknowledges a start so the
//  app keeps intercepting), "set-enabled", and diagnostics, which are logged.
//

import SafariServices
import os.log

private let prefix = "com.aswin.Retab."
private let commands = ["start.next", "start.prev", "step.next", "step.prev", "commit", "cancel"]
private let pollTimeout: TimeInterval = 4
private let commandLifetime: TimeInterval = 2
private let log = OSLog(subsystem: "com.aswin.Retab", category: "extension")

private final class CommandQueue: @unchecked Sendable {
    static let shared = CommandQueue()

    private struct Waiter {
        let poller: String
        let context: NSExtensionContext
        let cursor: Int
        let since: Date
        var timeout: DispatchWorkItem
    }

    private let lock = NSLock()
    private var entries: [(seq: Int, time: Date, command: String)] = []
    private var lastSeq = 0
    private var waiting: [String: Waiter] = [:] // "poller#slot" -> open poll

    private init() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        for command in commands {
            CFNotificationCenterAddObserver(center, nil, { _, _, name, _, _ in
                guard let name = name?.rawValue as String? else { return }
                CommandQueue.shared.push(String(name.dropFirst((prefix + "cmd.").count)))
            }, (prefix + "cmd." + command) as CFString, nil, .deliverImmediately)
        }
    }

    func push(_ command: String) {
        lock.lock()
        lastSeq += 1
        entries.append((lastSeq, Date(), command))
        prune()
        // Wake the freshest slot of each page; its sibling stays open.
        var chosen: [String: (key: String, waiter: Waiter)] = [:]
        for (key, waiter) in waiting where waiter.since > (chosen[waiter.poller]?.waiter.since ?? .distantPast) {
            chosen[waiter.poller] = (key, waiter)
        }
        for (key, _) in chosen.values { waiting.removeValue(forKey: key) }
        lock.unlock()
        os_log(.default, log: log, "command %{public}@ -> %d page(s)", command, chosen.count)
        for (_, waiter) in chosen.values {
            waiter.timeout.cancel()
            deliver(to: waiter.context, after: waiter.cursor)
        }
    }

    func poll(_ context: NSExtensionContext, poller: String, slot: Int, after: Int?) {
        let key = "\(poller)#\(slot)"
        lock.lock()
        let cursor = after ?? lastSeq
        let previous = waiting.removeValue(forKey: key)
        previous?.timeout.cancel()
        let ready = entries.contains { $0.seq > cursor }
        if !ready {
            waiting[key] = Waiter(poller: poller, context: context, cursor: cursor, since: Date(),
                                  timeout: scheduleTimeout(key, context))
        }
        lock.unlock()
        if after == nil { os_log(.default, log: log, "page %{public}@ slot %d connected", poller, slot) }
        previous.map { reply($0.context, ["events": [], "seq": $0.cursor]) }
        if ready { deliver(to: context, after: cursor) }
    }

    private func scheduleTimeout(_ key: String, _ context: NSExtensionContext) -> DispatchWorkItem {
        let item = DispatchWorkItem { [weak self] in self?.expire(key, context) }
        DispatchQueue.global().asyncAfter(deadline: .now() + pollTimeout, execute: item)
        return item
    }

    private func expire(_ key: String, _ context: NSExtensionContext) {
        lock.lock()
        guard var waiter = waiting[key], waiter.context === context else { lock.unlock(); return }
        let siblingWaiting = waiting.contains { $0.key != key && $0.value.poller == waiter.poller }
        if !siblingWaiting {
            // Never leave the page without an open poll.
            waiter.timeout = scheduleTimeout(key, context)
            waiting[key] = waiter
            lock.unlock()
            return
        }
        waiting.removeValue(forKey: key)
        lock.unlock()
        reply(context, ["events": [], "seq": waiter.cursor])
    }

    private func deliver(to context: NSExtensionContext, after cursor: Int) {
        lock.lock()
        let pending = entries.filter { $0.seq > cursor }
        let seq = max(cursor, pending.last?.seq ?? cursor)
        lock.unlock()
        reply(context, ["events": pending.map { [$0.seq, $0.command] as [Any] }, "seq": seq])
    }

    // Caller holds the lock.
    private func prune() {
        let cutoff = Date().addingTimeInterval(-commandLifetime)
        entries.removeAll { $0.time < cutoff }
    }
}

private func reply(_ context: NSExtensionContext, _ body: [String: Any]) {
    let response = NSExtensionItem()
    response.userInfo = [SFExtensionMessageKey: body]
    context.completeRequest(returningItems: [response], completionHandler: nil)
}

private func post(_ name: String) {
    CFNotificationCenterPostNotification(
        CFNotificationCenterGetDarwinNotifyCenter(),
        CFNotificationName((prefix + name) as CFString), nil, nil, true)
}

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let body = request?.userInfo?[SFExtensionMessageKey] as? [String: Any] ?? [:]
        let event = body["event"] as? String ?? ""

        switch event {
        case "poll":
            CommandQueue.shared.poll(context, poller: body["id"] as? String ?? "",
                                     slot: body["slot"] as? Int ?? 0, after: body["after"] as? Int)
            return
        case "got":
            os_log(.default, log: log, "ack from poller %{public}@", body["id"] as? String ?? "?")
            post("ack")
        case "set-enabled":
            post((body["enabled"] as? Bool ?? true) ? "enabled" : "disabled")
        default:
            // Event name only: the log is readable by anything on the Mac.
            os_log(.default, log: log, "Retab extension: %{public}@", event)
        }
        reply(context, ["ok": true])
    }
}
