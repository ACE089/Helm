import AppKit
import NaturalLanguage
import SwiftUI
import Translation

typealias Callback = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<UInt8>?, Int) -> Void

private let statusOk: Int32 = 0
private let statusUnavailable: Int32 = 1
private let statusUnsupported: Int32 = 2
private let statusUnidentified: Int32 = 3
private let statusFailed: Int32 = 4
private let statusCancelled: Int32 = 5
private let statusDownloading: Int32 = 6

private func respond(_ callback: Callback, _ context: UnsafeMutableRawPointer?, _ status: Int32, _ text: String = "") {
    let bytes = Array(text.utf8)
    bytes.withUnsafeBufferPointer { callback(context, status, $0.baseAddress, $0.count) }
}

private func languageCode(_ language: Locale.Language) -> String? {
    guard let code = language.languageCode?.identifier else { return nil }
    if code == "zh" {
        return language.script?.identifier == "Hant" ? "zh-TW" : "zh-CN"
    }
    return code
}

private func stripPlaceholders(_ text: String) -> String {
    text.replacingOccurrences(of: "__H\\d+__", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func detectSourceLanguage(_ text: String) -> Locale.Language? {
    let clean = stripPlaceholders(text)
    guard !clean.isEmpty else { return nil }
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(clean)
    if let best = recognizer.languageHypotheses(withMaximum: 1).first, best.value >= 0.35 {
        return Locale.Language(identifier: best.key.rawValue)
    }
    if let dominant = recognizer.dominantLanguage, dominant != .undetermined {
        return Locale.Language(identifier: dominant.rawValue)
    }
    return nil
}

private func hasSubstantialLatinRun(_ text: String) -> Bool {
    let pattern = "[A-Za-z]{2,}(?:\\s+[A-Za-z]{2,}){4,}"
    return text.range(of: pattern, options: .regularExpression) != nil
}

@_cdecl("helm_translation_matches_target")
func translationMatchesTarget(
    _ textBytes: UnsafePointer<UInt8>, _ textLength: Int, _ language: UnsafePointer<CChar>
) -> Bool {
    let raw = String(decoding: UnsafeBufferPointer(start: textBytes, count: textLength), as: UTF8.self)
    let clean = stripPlaceholders(raw)
    guard !clean.isEmpty else { return true }
    let target = Locale.Language(identifier: String(cString: language))
    let targetCode = languageCode(target)
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(clean)
    guard let best = recognizer.languageHypotheses(withMaximum: 1).first, best.value >= 0.85 else {
        return false
    }
    guard languageCode(Locale.Language(identifier: best.key.rawValue)) == targetCode else {
        return false
    }
    if (targetCode == "zh-CN" || targetCode == "zh-TW") && hasSubstantialLatinRun(clean) {
        return false
    }
    return true
}

@_cdecl("helm_apple_translation_languages")
func translationLanguages(_ context: UnsafeMutableRawPointer?, _ callback: Callback) {
    guard #available(macOS 15.0, *) else {
        respond(callback, context, statusUnavailable)
        return
    }
    Task { @MainActor in
        let supported = await LanguageAvailability().supportedLanguages
        let languages = Set(supported.compactMap(languageCode)).sorted()
        respond(callback, context, statusOk, languages.joined(separator: ","))
    }
}

@available(macOS 15.0, *)
private struct TranslationView: View {
    let source: Locale.Language?
    let target: Locale.Language
    let action: (TranslationSession) async -> Void

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .translationTask(source: source, target: target, action: action)
    }
}

@available(macOS 15.0, *)
@MainActor
private final class TranslationCoordinator {
    private final class Job {
        var view: NSHostingView<TranslationView>?
        var task: Task<Void, Never>?
        var isPromptJob = false
        let context: UnsafeMutableRawPointer?
        let callback: Callback

        init(context: UnsafeMutableRawPointer?, callback: Callback) {
            self.context = context
            self.callback = callback
        }
    }

    private static var jobs: [UInt64: Job] = [:]
    private static var dismissedPairs: Set<String> = []
    private static var promptActive = false

    #if HELM_MACOS_26_SDK
    private static var cachedSessions: [String: AnyObject] = [:]
    #endif

    private static func pairKey(source: Locale.Language?, target: Locale.Language) -> String {
        let src = source.flatMap(languageCode) ?? "auto"
        let dst = languageCode(target) ?? target.minimalIdentifier
        return "\(src)->\(dst)"
    }

    private static func targetWildcard(_ target: Locale.Language) -> String {
        let dst = languageCode(target) ?? target.minimalIdentifier
        return "auto->\(dst)"
    }

    private static func checkStatus(
        text: String, target: Locale.Language
    ) async -> (status: LanguageAvailability.Status?, source: Locale.Language?, errorCode: Int32?) {
        let availability = LanguageAvailability()
        let detected = detectSourceLanguage(text)
        do {
            let status = try await availability.status(for: text, to: target)
            return (status, detected, nil)
        } catch TranslationError.unsupportedLanguagePairing,
                TranslationError.unsupportedSourceLanguage,
                TranslationError.unsupportedTargetLanguage {
            return (.unsupported, detected, statusUnsupported)
        } catch TranslationError.unableToIdentifyLanguage {
            if let source = detected {
                let status = await availability.status(from: source, to: target)
                return (status, source, nil)
            }
            return (nil, nil, statusUnidentified)
        } catch {
            if let source = detected {
                let status = await availability.status(from: source, to: target)
                return (status, source, nil)
            }
            return (nil, nil, statusFailed)
        }
    }

    private static func checkStatus(source: Locale.Language?, text: String, target: Locale.Language) async -> LanguageAvailability.Status? {
        let availability = LanguageAvailability()
        if let source {
            return await availability.status(from: source, to: target)
        }
        return try? await availability.status(for: text, to: target)
    }

    private static func mapError(_ error: Error, wasDownloading: Bool) -> Int32 {
        if error is CancellationError {
            return wasDownloading ? statusDownloading : statusCancelled
        }
        #if HELM_MACOS_26_SDK
        if #available(macOS 26.0, *) {
            if TranslationError.notInstalled ~= error {
                return statusDownloading
            }
            if TranslationError.alreadyCancelled ~= error {
                return wasDownloading ? statusDownloading : statusCancelled
            }
        }
        #endif
        switch error {
        case TranslationError.unsupportedLanguagePairing,
             TranslationError.unsupportedSourceLanguage,
             TranslationError.unsupportedTargetLanguage:
            return statusUnsupported
        case TranslationError.unableToIdentifyLanguage:
            return statusUnidentified
        default:
            return wasDownloading ? statusDownloading : statusFailed
        }
    }

    static func start(
        id: UInt64,
        window: NSWindow?,
        text: String,
        target: Locale.Language,
        allowPrompt: Bool,
        probeOnly: Bool,
        context: UnsafeMutableRawPointer?,
        callback: Callback
    ) {
        let job = Job(context: context, callback: callback)
        jobs[id] = job

        job.task = Task { @MainActor in
            guard jobs[id] != nil, !Task.isCancelled else { return }

            let checked = await checkStatus(text: text, target: target)
            guard jobs[id] != nil, !Task.isCancelled else { return }

            if let errorCode = checked.errorCode {
                finish(id: id, status: errorCode)
                return
            }
            guard let status = checked.status else {
                finish(id: id, status: statusFailed)
                return
            }

            let source = checked.source
            let key = pairKey(source: source, target: target)
            let wildcard = targetWildcard(target)

            switch status {
            case .unsupported:
                finish(id: id, status: statusUnsupported)
                return

            case .installed:
                dismissedPairs.remove(key)
                dismissedPairs.remove(wildcard)
                if probeOnly {
                    finish(id: id, status: statusOk)
                    return
                }
                await translateInstalled(id: id, window: window, text: text, source: source, target: target, key: key)
                return

            case .supported:
                if probeOnly {
                    finish(id: id, status: statusDownloading)
                    return
                }
                // Never pop the download sheet repeatedly after the user dismissed it or while one is open.
                let alreadyDismissed = dismissedPairs.contains(key) || dismissedPairs.contains(wildcard)
                if promptActive || (!allowPrompt && alreadyDismissed) {
                    finish(id: id, status: statusDownloading)
                    return
                }
                guard let contentView = window?.contentView else {
                    finish(id: id, status: statusDownloading)
                    return
                }
                promptActive = true
                job.isPromptJob = true
                dismissedPairs.insert(key)
                dismissedPairs.insert(wildcard)
                presentDownloadAndTranslate(
                    id: id,
                    contentView: contentView,
                    text: text,
                    source: source,
                    target: target,
                    key: key,
                    wildcard: wildcard
                )
                return

            @unknown default:
                finish(id: id, status: statusFailed)
                return
            }
        }
    }

    private static func translateInstalled(
        id: UInt64,
        window: NSWindow?,
        text: String,
        source: Locale.Language?,
        target: Locale.Language,
        key: String
    ) async {
        #if HELM_MACOS_26_SDK
        if #available(macOS 26.0, *), let source {
            let session: TranslationSession
            if let existing = cachedSessions[key] as? TranslationSession {
                session = existing
            } else {
                let created = TranslationSession(installedSource: source, target: target)
                cachedSessions[key] = created
                session = created
            }
            do {
                let response = try await session.translate(text)
                finish(id: id, status: statusOk, text: response.targetText)
            } catch TranslationError.nothingToTranslate {
                finish(id: id, status: statusOk, text: text)
            } catch {
                cachedSessions.removeValue(forKey: key)
                let code = mapError(error, wasDownloading: false)
                if code == statusDownloading {
                    dismissedPairs.insert(key)
                }
                finish(id: id, status: code)
            }
            return
        }
        #endif

        guard let contentView = window?.contentView else {
            finish(id: id, status: statusUnavailable)
            return
        }
        runHostedTask(id: id, contentView: contentView, source: source, target: target) { session in
            guard jobs[id] != nil, !Task.isCancelled else { return }
            do {
                let response = try await session.translate(text)
                finish(id: id, status: statusOk, text: response.targetText)
            } catch TranslationError.nothingToTranslate {
                finish(id: id, status: statusOk, text: text)
            } catch {
                finish(id: id, status: mapError(error, wasDownloading: false))
            }
        }
    }

    private static func presentDownloadAndTranslate(
        id: UInt64,
        contentView: NSView,
        text: String,
        source: Locale.Language?,
        target: Locale.Language,
        key: String,
        wildcard: String
    ) {
        runHostedTask(id: id, contentView: contentView, source: source, target: target) { session in
            guard jobs[id] != nil, !Task.isCancelled else { return }
            if source != nil {
                do {
                    try await session.prepareTranslation()
                } catch {
                    let latest = await checkStatus(source: source, text: text, target: target)
                    if latest != .installed {
                        finish(id: id, status: mapError(error, wasDownloading: true))
                        return
                    }
                }
                guard jobs[id] != nil, !Task.isCancelled else { return }
                let latest = await checkStatus(source: source, text: text, target: target)
                guard latest == .installed else {
                    // User clicked Done so downloads continue in the background. Keep dismissed so we don't re-prompt.
                    finish(id: id, status: statusDownloading)
                    return
                }
            }
            do {
                let response = try await session.translate(text)
                dismissedPairs.remove(key)
                dismissedPairs.remove(wildcard)
                finish(id: id, status: statusOk, text: response.targetText)
            } catch TranslationError.nothingToTranslate {
                finish(id: id, status: statusOk, text: text)
            } catch {
                let latest = await checkStatus(source: source, text: text, target: target)
                if latest == .supported {
                    finish(id: id, status: statusDownloading)
                } else {
                    finish(id: id, status: mapError(error, wasDownloading: true))
                }
            }
        }
    }

    private static func runHostedTask(
        id: UInt64,
        contentView: NSView,
        source: Locale.Language?,
        target: Locale.Language,
        action: @escaping (TranslationSession) async -> Void
    ) {
        guard let job = jobs[id] else { return }
        let root = TranslationView(source: source, target: target, action: action)
        let view = NSHostingView(rootView: root)
        view.frame = NSRect(x: 0, y: 0, width: 1, height: 1)
        job.view = view
        contentView.addSubview(view)
    }

    static func finish(id: UInt64, status: Int32, text: String = "") {
        guard let job = jobs.removeValue(forKey: id) else { return }
        if job.isPromptJob {
            promptActive = false
        }
        job.task?.cancel()
        job.view?.removeFromSuperview()
        respond(job.callback, job.context, status, text)
    }
}

@_cdecl("helm_apple_translation_start")
@MainActor
func translationStart(
    _ id: UInt64,
    _ windowPtr: UnsafeMutableRawPointer?,
    _ textBytes: UnsafePointer<UInt8>,
    _ textLength: Int,
    _ language: UnsafePointer<CChar>,
    _ allowPrompt: Bool,
    _ probeOnly: Bool,
    _ context: UnsafeMutableRawPointer?,
    _ callback: Callback
) {
    guard #available(macOS 15.0, *) else {
        respond(callback, context, statusUnavailable)
        return
    }
    let window = windowPtr.map { Unmanaged<NSWindow>.fromOpaque($0).takeUnretainedValue() }
    let text = String(decoding: UnsafeBufferPointer(start: textBytes, count: textLength), as: UTF8.self)
    let target = Locale.Language(identifier: String(cString: language))
    TranslationCoordinator.start(
        id: id,
        window: window,
        text: text,
        target: target,
        allowPrompt: allowPrompt,
        probeOnly: probeOnly,
        context: context,
        callback: callback
    )
}

@_cdecl("helm_apple_translation_cancel")
@MainActor
func translationCancel(_ id: UInt64) {
    if #available(macOS 15.0, *) {
        TranslationCoordinator.finish(id: id, status: statusCancelled)
    }
}
