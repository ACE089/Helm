import AppKit
import NaturalLanguage
import SwiftUI
import Translation

typealias Callback = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<UInt8>?, Int) -> Void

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

@_cdecl("helm_translation_matches_target")
func translationMatchesTarget(
    _ textBytes: UnsafePointer<UInt8>, _ textLength: Int, _ language: UnsafePointer<CChar>
) -> Bool {
    let text = String(decoding: UnsafeBufferPointer(start: textBytes, count: textLength), as: UTF8.self)
    let target = Locale.Language(identifier: String(cString: language))
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(text)
    guard let best = recognizer.languageHypotheses(withMaximum: 1).first, best.value >= 0.8 else {
        return false
    }
    return languageCode(Locale.Language(identifier: best.key.rawValue)) == languageCode(target)
}

@_cdecl("helm_apple_translation_languages")
func translationLanguages(_ context: UnsafeMutableRawPointer?, _ callback: Callback) {
    guard #available(macOS 15.0, *) else {
        respond(callback, context, 1)
        return
    }
    Task { @MainActor in
        let supported = await LanguageAvailability().supportedLanguages
        let languages = Set(supported.compactMap(languageCode)).sorted()
        respond(callback, context, 0, languages.joined(separator: ","))
    }
}

@available(macOS 15.0, *)
private struct TranslationView: View {
    let target: Locale.Language
    let action: (TranslationSession) async -> Void

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .translationTask(source: nil, target: target, action: action)
    }
}

@available(macOS 15.0, *)
@MainActor
private final class TranslationJob {
    private static var jobs: [UInt64: TranslationJob] = [:]

    private let view: NSHostingView<TranslationView>
    private let context: UnsafeMutableRawPointer?
    private let callback: Callback

    private init(view: NSHostingView<TranslationView>, context: UnsafeMutableRawPointer?, callback: Callback) {
        self.view = view
        self.context = context
        self.callback = callback
    }

    static func start(
        id: UInt64, window: NSWindow, text: String, target: Locale.Language,
        context: UnsafeMutableRawPointer?, callback: Callback
    ) {
        guard let contentView = window.contentView else {
            respond(callback, context, 1)
            return
        }

        let root = TranslationView(target: target) { session in
            guard jobs[id] != nil, !Task.isCancelled else { return }
            do {
                let response = try await session.translate(text)
                finish(id: id, status: 0, text: response.targetText)
            } catch TranslationError.unsupportedLanguagePairing,
                    TranslationError.unsupportedSourceLanguage,
                    TranslationError.unsupportedTargetLanguage {
                finish(id: id, status: 2)
            } catch TranslationError.unableToIdentifyLanguage {
                finish(id: id, status: 3)
            } catch TranslationError.nothingToTranslate {
                finish(id: id, status: 0, text: text)
            } catch {
                finish(id: id, status: 4)
            }
        }
        let view = NSHostingView(rootView: root)
        view.frame = NSRect(x: 0, y: 0, width: 1, height: 1)
        jobs[id] = TranslationJob(view: view, context: context, callback: callback)
        contentView.addSubview(view)
    }

    static func finish(id: UInt64, status: Int32, text: String = "") {
        guard let job = jobs.removeValue(forKey: id) else { return }
        job.view.removeFromSuperview()
        respond(job.callback, job.context, status, text)
    }
}

@_cdecl("helm_apple_translation_start")
@MainActor
func translationStart(
    _ id: UInt64, _ windowPtr: UnsafeMutableRawPointer, _ textBytes: UnsafePointer<UInt8>, _ textLength: Int,
    _ language: UnsafePointer<CChar>, _ context: UnsafeMutableRawPointer?, _ callback: Callback
) {
    guard #available(macOS 15.0, *) else {
        respond(callback, context, 1)
        return
    }
    let window = Unmanaged<NSWindow>.fromOpaque(windowPtr).takeUnretainedValue()
    let text = String(decoding: UnsafeBufferPointer(start: textBytes, count: textLength), as: UTF8.self)
    let target = Locale.Language(identifier: String(cString: language))
    TranslationJob.start(id: id, window: window, text: text, target: target, context: context, callback: callback)
}

@_cdecl("helm_apple_translation_cancel")
@MainActor
func translationCancel(_ id: UInt64) {
    if #available(macOS 15.0, *) {
        TranslationJob.finish(id: id, status: 5)
    }
}
