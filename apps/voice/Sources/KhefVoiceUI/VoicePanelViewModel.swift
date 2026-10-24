import AppKit
import Foundation
import CoreGraphics
import UniformTypeIdentifiers
import KhefVoiceCore

@MainActor
final class VoicePanelViewModel: ObservableObject {
    private enum DefaultsKey {
        static let selectedTarget = "voice.selectedTarget"
        static let recentTargetIDs = "voice.recentTargetIDs"
        static let instanceID = "voice.instanceID"
        static let speakReplies = "voice.speakReplies"
    }

    /// How long before the app tells the user the agent is taking a while. The
    /// exchange is NOT abandoned here — polling continues.
    private static let stillWorkingAfter: TimeInterval = 120
    /// Matches the server's exchange TTL. After this the exchange is gone
    /// server-side, so polling stops rather than running forever.
    private static let giveUpAfter: TimeInterval = 900
    private static let defaultReplyPollInterval: UInt64 = 2_000_000_000 // 2s

    /// What the poll loop awaits between cycles.
    ///
    /// Injectable so tests can drive the loop deterministically instead of
    /// sleeping on wall-clock time — a 1ms sleep is still scheduler-dependent,
    /// and a test that races the scheduler can be green without exercising the
    /// overlap it claims. Production uses the real 2s sleep.
    private let waitBetweenPolls: @Sendable () async -> Void
    /// Slower than the active poll — this only catches replies no send is
    /// tracking, so latency matters far less than it does mid-conversation.
    private static let recoveryPollInterval: UInt64 = 15_000_000_000 // 15s

    @Published var state: VoiceComposerState = .idle
    @Published var transcript = ""
    @Published var draftTarget = ""
    @Published var selectedTargets: Set<String> = []
    @Published var sessions: [ActiveSession] = []
    @Published var recentTargets: [ActiveSession] = []
    @Published var isSessionPickerExpanded = false
    @Published var sessionSearch = ""
    @Published var isBusy = false
    @Published var statusMessage = "Tap to record"
    @Published var errorMessage: String?
    @Published var didJustSend = false
    @Published var audioLevels: [CGFloat] = Array(repeating: 0.08, count: 12)

    /// Replies that have arrived and not yet been dismissed, oldest first.
    @Published var replies: [VoiceReply] = []
    /// True once the agent has been working longer than `stillWorkingAfter`.
    @Published var isTakingAWhile = false
    /// Whether arriving replies are spoken aloud.
    ///
    /// Suppresses AUDIO ONLY — replies still arrive, display and are retained.
    /// Muting by pausing retrieval would let a backlog build and then autoplay
    /// on unmute, which is the one behavior the requirement rules out.
    @Published var speakReplies: Bool {
        didSet {
            defaults.set(speakReplies, forKey: DefaultsKey.speakReplies)
            // Turning it off stops the current utterance AND drops the queued
            // backlog, so a later arrival cannot pull an old entry and autoplay
            // it. The text stays visible, and the ids are still acknowledged.
            if !speakReplies {
                stopSpeaking()
                speechQueue.clearPending()
                // Protection just disappeared without any utterance finishing:
                // everything that was queued is gone, so entries held past
                // capacity have nothing keeping them any more.
                reconcileHistoryCapacity()
                acknowledgeDelivered()
            }
        }
    }

    /// True only while send creates are in flight.
    ///
    /// Distinct from `isBusy`, which `refreshSessions` sets every 10 seconds —
    /// gating the mic on that would silently refuse recording during routine
    /// background refreshes, breaking the app's primary function whenever the
    /// API was slow.
    @Published var isSendInFlight = false

    let senderName: String
    let instanceID: String

    private let apiClient: any VoiceBackend
    private let speechClient: any SpeechRecognizing
    private let speechPlayer: any SpeechPlaying
    /// Decides what to speak next, in arrival order, exactly once.
    private var speechQueue = SpeechQueue()
    /// Composer state to restore when playback ends.
    ///
    /// Playback must not destroy the user's phase: a reply arriving while they
    /// are reviewing a transcript should not drop them into `.sent`.
    private var stateBeforePlayback: VoiceComposerState?
    /// Bumped on every playback attempt. A completion from a stopped utterance
    /// can be scheduled and then run AFTER a replay has already started; without
    /// this it would settle the new attempt and could start a successor over it.
    private var playbackGeneration: UInt64 = 0
    private var recordingPrefix = ""
    private let defaults: UserDefaults

    /// Target IDS with an outstanding exchange — the authority for whether a
    /// send is possible, since the server reserves per target.
    @Published private(set) var awaitingTargetIDs: Set<String> = []

    /// Labels of targets that have not replied yet, for per-chip spinners.
    ///
    /// Comes from the coordinator's pending map rather than a count: with a
    /// multi-target send, "one still working" cannot say WHICH chip should
    /// spin, and picking wrong is worse than not showing it at all.
    @Published private(set) var awaitingTargetLabels: Set<String> = []

    /// Whether this target still owes a reply.
    func isAwaitingReply(from label: String) -> Bool {
        awaitingTargetLabels.contains(label)
    }
    private var replyPollTask: Task<Void, Never>?
    /// The in-flight send, retained so tests can await its completion instead of
    /// polling `isSendInFlight`. Nothing in production awaits it — `send()` stays
    /// fire-and-forget from the UI's perspective.
    private(set) var sendTask: Task<Void, Never>?
    /// The in-flight ACK orchestration, retained so a test can await the
    /// boundary between a backend failure and speechQueue.ackFailed. Same
    /// pattern as sendTask and replyPollTask; nothing in production awaits it.
    private(set) var ackTaskForTesting: Task<Void, Never>?

    /// Test hook: the active reply poll, so a test can await the cycle it
    /// released instead of spinning until state changes.
    var replyPollTaskForTesting: Task<Void, Never>? { replyPollTask }
    /// Stored so repeated onAppear cannot start duplicate 15s loops.
    private var recoveryTask: Task<Void, Never>?
    /// Owns the exchange lifecycle. The view model keeps presentation state and
    /// defers every send/abandon/poll decision here, so the tested state machine
    /// is the one that actually ships.
    private let coordinator: VoiceExchangeCoordinator
    /// Current time, injectable so tests can reach time-based thresholds.
    private let now: @Sendable () -> Date

    /// Delay primitive, injectable so timed transitions are testable.
    private let after: @Sendable (TimeInterval) async -> Void

    /// How long a deleted reply can be restored.
    static let undoWindow: TimeInterval = 4
    /// How long "Sent" shows before the panel moves to waiting.
    static let sentDisplayDuration: TimeInterval = 1.5

    /// Retained so a test can await the timed transition rather than sleep.
    private(set) var undoTask: Task<Void, Never>?
    private(set) var sentTask: Task<Void, Never>?

    /// What is currently being spoken, if anything.
    ///
    /// The view model owns this rather than the queue: progress and paused-ness
    /// are presentation, and `SpeechQueue` only needs to know its slot is
    /// occupied.
    struct Playback: Equatable {
        let replyID: String
        var progress: Double
        var isPaused: Bool
    }

    @Published private(set) var playback: Playback?

    /// The prompt that was last sent, for the quote line shown while awaiting.
    ///
    /// Retained explicitly rather than read from `transcript`: the composer is
    /// cleared on send and the user may start dictating a new prompt while the
    /// old one is still being answered, so the live transcript is not a
    /// reliable record of what was asked.
    @Published private(set) var lastSentPrompt = ""

    /// Ids queued by "Play unheard", oldest first, minus the one playing.
    @Published private(set) var unheardQueue: [String] = []

    /// Retention authority: what is kept, what was heard, what was deleted.
    ///
    /// `SpeechQueue` remains the delivery/order/ACK authority and knows nothing
    /// about any of this.
    @Published private(set) var history = ReplyHistory()

    /// Fired when a playback completion reaches its generation check, with the
    /// verdict. Test-only: it is the only way to prove a stale callback's Task
    /// actually RAN rather than assuming a separately-created Task implies it.
    ///
    /// `settle()` could not establish this — it awaited a Task it created
    /// itself, which has no ordering relationship to the callback's Task, so a
    /// mutant that removed the guard survived.
    var onPlaybackCompletionEvaluatedForTesting: ((_ accepted: Bool, _ source: String) -> Void)?

    /// `replies.count` when the current send began, so status text can describe
    /// this batch rather than the accumulated total.
    private var repliesAtSendTime = 0

    public init(
        apiClient: any VoiceBackend,
        speechClient: any SpeechRecognizing,
        speechPlayer: any SpeechPlaying = SpeechPlayerClient(),
        waitBetweenPolls: (@Sendable () async -> Void)? = nil,
        // Injectable so tests do not read or write the real user defaults,
        // where one test's mute choice would leak into the next.
        defaults: UserDefaults = .standard,
        // Injectable clock: the "still working" threshold is 120s, and a test
        // must reach it without sleeping for two minutes.
        now: @escaping @Sendable () -> Date = { Date() },
        // Injectable delay for the undo window and the transient sent state.
        // A `Task.sleep`-based test can only prove a timeout by waiting for it,
        // which is the vacuous-synchronization shape this suite keeps hitting.
        after: @escaping @Sendable (TimeInterval) async -> Void = { seconds in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        }
    ) {
        self.after = after
        self.now = now
        self.speechPlayer = speechPlayer
        self.defaults = defaults
        // Default ON: the feature's purpose is to be heard. The persisted choice
        // wins on every later launch.
        self.speakReplies = defaults.object(forKey: DefaultsKey.speakReplies) as? Bool ?? true
        let interval = Self.defaultReplyPollInterval
        self.waitBetweenPolls = waitBetweenPolls ?? {
            try? await Task.sleep(nanoseconds: interval)
        }
        self.apiClient = apiClient
        self.speechClient = speechClient
        self.senderName = ProcessInfo.processInfo.environment["KHEF_USER_NAME"] ?? NSUserName()
        let resolvedInstanceID = Self.loadOrCreateInstanceID(defaults: defaults)
        self.instanceID = resolvedInstanceID
        // ONE clock. The coordinator times per-exchange expiry and the view
        // model times the still-working cue; two independent clocks would drift
        // in tests and disagree about when a wait had aged out.
        self.coordinator = VoiceExchangeCoordinator(
            backend: apiClient,
            instanceID: resolvedInstanceID,
            now: now
        )
        let saved = defaults.string(forKey: DefaultsKey.selectedTarget) ?? ""
        self.draftTarget = saved
        if !saved.isEmpty {
            self.selectedTargets = [saved]
        }
    }

    /// This installation's inbox address, generated once and kept for the life of
    /// the install.
    ///
    /// A bare canonical UUID by design — no username, no address shape. The API
    /// validates the format and owns Redis key construction, so the client never
    /// builds a key. Per-install rather than per-user because two Macs pointed at
    /// one API would otherwise share an inbox and steal each other's replies.
    private static func loadOrCreateInstanceID(defaults: UserDefaults) -> String {
        if let existing = defaults.string(forKey: DefaultsKey.instanceID),
           UUID(uuidString: existing) != nil {
            return existing.lowercased()
        }
        let fresh = UUID().uuidString.lowercased()
        defaults.set(fresh, forKey: DefaultsKey.instanceID)
        return fresh
    }

    var selectedTarget: ActiveSession? {
        sessions.first(where: { $0.id == draftTarget || $0.nickname == draftTarget })
            ?? recentTargets.first(where: { $0.id == draftTarget || $0.nickname == draftTarget })
    }

    /// Requires at least one target that actually resolves to a known session,
    /// not merely a nonempty selection.
    ///
    /// `selectedTargets` can be nonempty while resolving to nothing: a target
    /// persisted from a previous launch is restored at init, before any refresh
    /// has run, and stays that way indefinitely if the API is unreachable. With
    /// only an isEmpty check, send() would loop over zero targets, record no
    /// error, and fall into the success branch reporting "Sent to 0 sessions".
    var canSend: Bool {
        // Operation gates: sending while the recogniser is live changes
        // composer state with the mic still capturing, and a second click
        // during a send launches a second coordinator Task.
        guard state != .recording, !isSendInFlight, !isCancellingWait else { return false }
        guard !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        // PER TARGET, not "is anything outstanding". Blocking on any wait meant
        // waiting on one session prevented sending to an unrelated one, and the
        // only escape was cancelling the reply you were waiting for.
        return !eligibleTargets.isEmpty
    }

    /// Selected targets that could actually receive this send.
    ///
    /// A target that cannot speak a reply back takes no reservation, so it is
    /// always eligible; a reply-capable one is eligible only when it does not
    /// already owe a reply.
    var eligibleTargets: [(id: String, label: String)] {
        resolveTargets().filter { target in
            guard let session = sessions.first(where: { $0.id == target.id }) else { return false }
            guard session.supportsVoiceReplies else { return true }
            return !awaitingTargetIDs.contains(target.id)
        }
    }

    /// Selected targets skipped because they still owe a reply.
    var blockedTargets: [String] {
        let eligible = Set(eligibleTargets.map(\.id))
        return resolveTargets().filter { !eligible.contains($0.id) }.map(\.label)
    }

    /// Why Send is disabled, for the button's tooltip. nil when it is enabled.
    ///
    /// canSend blocks before send()'s guard can surface its message, so without
    /// this the user just sees a dead button with no stated reason.
    var sendBlockedReason: String? {
        // Must mirror `canSend`, including the state gates: returning nil here
        // while canSend is false tells the user Send is available when it is
        // refused.
        if state == .recording { return "Stop recording first" }
        if isSendInFlight { return "Already sending\u{2026}" }
        if isCancellingWait { return "Stopping wait\u{2026}" }
        let blocked = blockedTargets
        if !blocked.isEmpty, eligibleTargets.isEmpty {
            return blocked.count == 1
                ? "\(blocked[0]) still owes a reply"
                : "\(blocked.joined(separator: ", ")) still owe replies"
        }
        if transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Record something first"
        }
        if resolveTargets().isEmpty {
            return selectedTargets.isEmpty
                ? "Select a session to send to"
                : "Selected session is no longer active"
        }
        return nil
    }

    var filteredSessionGroups: [SessionGroup] {
        let q = sessionSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = q.isEmpty
            ? sessions
            : sessions.filter {
                $0.displayName.lowercased().contains(q) || $0.projectName.lowercased().contains(q)
            }

        let grouped = Dictionary(grouping: filtered, by: \.projectName)
        return grouped.keys.sorted().map { key in
            SessionGroup(name: key, sessions: grouped[key, default: []].sorted { $0.displayName < $1.displayName })
        }
    }

    func onAppear() {
        Task { await refreshSessions() }
        // Continuous, not one-shot: a reply can land long after launch when the
        // app restarted mid-wait.
        startInboxRecoveryPolling()
        startSessionPolling()
    }

    private func startSessionPolling() {
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 10_000_000_000) // 10 seconds
                guard let self else { return }
                await self.refreshSessions()
            }
        }
    }

    func refreshSessions() async {
        isBusy = true
        defer { isBusy = false }

        do {
            let fetched = try await apiClient.fetchActiveSessions()
            let active = fetched
                .filter(\.isActive)
                .sorted { lhs, rhs in
                    if lhs.projectName == rhs.projectName {
                        return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
                    }
                    return lhs.projectName.localizedCaseInsensitiveCompare(rhs.projectName) == .orderedAscending
                }

            sessions = active
            restoreRecentTargets(from: active)
            // Prune stale selections that no longer match any active session.
            let validKeys = Set(active.flatMap { [$0.nickname, $0.id].compactMap { $0 } })
            selectedTargets = selectedTargets.intersection(validKeys)

            let draftBefore = draftTarget
            if !validKeys.contains(draftTarget) {
                draftTarget = selectedTargets.first ?? ""
            }
            // Prefer a Claude session when nothing is selected, since that is the
            // only kind that can speak a reply back — but any active session is a
            // valid dictation target, so fall back to the first one.
            if selectedTargets.isEmpty,
               let first = recentTargets.first(where: { $0.supportsVoiceReplies })
                   ?? active.first(where: { $0.supportsVoiceReplies })
                   ?? recentTargets.first
                   ?? active.first {
                let key = first.nickname ?? first.id
                draftTarget = key
                selectedTargets = [key]
            }
            // Persist whenever refresh changed the effective selection, including
            // clearing it. Pruning only in memory would let a stale value (e.g. a
            // Codex target saved before this build) return on every launch and be
            // re-pruned every time — repaired once per process, never durably.
            if draftTarget != draftBefore {
                persistSelectedTarget()
            }
            statusMessage = active.isEmpty ? "No active sessions found" : "Tap to record"
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
            statusMessage = "Unable to load sessions"
        }
    }

    func toggleSessionPicker() {
        isSessionPickerExpanded.toggle()
    }

    func selectSession(_ session: ActiveSession) {
        let key = session.nickname ?? session.id
        // A session can already be selected under its OTHER key: selected once
        // before its nickname arrived (stored by id) and again after (stored by
        // nickname) leaves two entries for one session, which shows as a
        // duplicate chip and a bare id in the subtitle. Deselecting must clear
        // both, and selecting must not leave a stale one behind.
        let alternateKey = session.nickname == nil ? nil : session.id
        let isSelected = selectedTargets.contains(key)
            || (alternateKey.map { selectedTargets.contains($0) } ?? false)

        if isSelected {
            selectedTargets.remove(key)
            if let alternateKey { selectedTargets.remove(alternateKey) }
            if draftTarget == key || draftTarget == alternateKey {
                draftTarget = selectedTargets.first ?? ""
            }
        } else {
            selectedTargets.insert(key)
            draftTarget = key
        }
        persistSelectedTarget()
        pushRecentTarget(session)
        didJustSend = false
    }

    func startRecording() {
        guard state != .recording else { return }
        // Creates are in flight; starting a recording here would request an
        // abandon and then have the send's completion overwrite the newer
        // recording state.
        guard !isSendInFlight else { return }
        // Never record over playback. The interrupted reply is DROPPED from the
        // speak queue rather than requeued — requeuing replayed it in full on
        // every stop. It stays in ReplyHistory, the retention authority, and
        // can be played again from there on request.
        // Opening the mic PAUSES: the reply keeps its position and can be
        // resumed on request. It never resumes on its own — that auto-restart
        // was the bug Roger reported. Explicit Stop, mute, delete and playing
        // another row still interrupt.
        // Retire the completion ONLY when the utterance is actually gone.
        //
        // A PAUSED utterance is still live and will deliver its completion when
        // it eventually finishes — the closure captured the generation current
        // at `speak()`. Bumping unconditionally invalidated that closure, so a
        // resumed reply finished into a rejected callback: the queue slot
        // stayed occupied, nothing was marked heard, the successor never ran.
        if playback != nil {
            if speechPlayer.pause() {
                playback?.isPaused = true
            } else {
                // Pause REFUSED and audio is still live. Bumping the generation
                // alone would open the microphone over it and leave the queue
                // slot occupied forever. Fall back to the proven stop path:
                // losing the reply's position is far better than recording over
                // it with a wedged queue.
                stopSpeaking()
            }
        } else {
            playbackGeneration &+= 1
        }
        if state == .playing {
            restoreStateAfterPlayback()
        }
        // A wait that is ALREADY outstanding is kept alive: abandoning it here
        // deleted the exchange server-side, so a reply produced while the mic
        // was live had nowhere to land and was lost outright. Recording over a
        // wait must defer the reply, not cancel it.
        //
        // The hazard the old unconditional abandon avoided was a late poll
        // mutating COMPOSER state (`state`, `statusMessage`) mid-dictation.
        // That is handled at the point of mutation instead — see `pollOnce`,
        // which ingests replies but leaves the composer alone while recording.
        // Nothing to abandon: an explicit cancel or discard is the only way to
        // release an exchange now.
        errorMessage = nil
        didJustSend = false
        recordingPrefix = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        state = .recording
        statusMessage = "Recording\u{2026}"

        // The Task holds `self` strongly (as it always did); saying so makes
        // that explicit next to the callbacks' `[weak self]`, which the
        // compiler otherwise flags as conflicting ownership.
        Task { [self] in
            do {
                try await speechClient.startRecording { [weak self] fullText in
                    guard let self else { return }
                    // The recognizer already accumulates across timeouts and
                    // paragraph breaks. We just prepend any existing transcript
                    // (for Append) as its own paragraph.
                    let prefix = self.recordingPrefix
                    if prefix.isEmpty {
                        self.transcript = fullText
                    } else if fullText.isEmpty {
                        self.transcript = prefix
                    } else {
                        self.transcript = "\(prefix)\n\n\(fullText)"
                    }
                } onLevel: { [weak self] level in
                    self?.pushAudioLevel(level)
                }
            } catch {
                self.state = .idle
                self.statusMessage = "Recording failed"
                self.errorMessage = error.localizedDescription
                self.resetAudioLevels()
            }
        }
    }

    /// Drain anything the queue deferred while the microphone was open.
    private func resumeDeferredPlayback() {
        speakNextIfPossible()
        acknowledgeDelivered()
    }

    func stopRecording() {
        guard state == .recording else { return }
        isBusy = true

        Task {
            defer { self.isBusy = false }

            do {
                let text = try await speechClient.stopRecording()
                let prefix = self.recordingPrefix
                if prefix.isEmpty {
                    self.transcript = text
                } else if text.isEmpty {
                    self.transcript = prefix
                } else {
                    self.transcript = "\(prefix)\n\n\(text)"
                }
                self.state = .review
                self.statusMessage = "Review transcript"
                self.resetAudioLevels()
                // The mic tap is down; anything deferred can speak now.
                self.resumeDeferredPlayback()
            } catch {
                self.state = .idle
                self.statusMessage = "Recording failed"
                self.errorMessage = error.localizedDescription
                self.resetAudioLevels()
                self.resumeDeferredPlayback()
            }
        }
    }

    /// Empty the prompt without touching anything else.
    ///
    /// Distinct from `resetComposer`, which also abandons an outstanding
    /// exchange and forces `.idle` — labelling that "Clear the prompt" was a
    /// lie, and during playback it left audio running under an idle composer.
    /// Roger's requirement that sent text stay editable is a text-level
    /// concern, so the control that clears it is too.
    func clearTranscript() {
        guard state != .recording else { return }
        transcript = ""
        recordingPrefix = ""
        didJustSend = false
    }

    func resetComposer() {
        // Discard abandons an in-flight wait like any other exit path; without
        // this the poll and the server-side reservations outlive the UI that
        // was tracking them.
        abandonAwaiting()
        transcript = ""
        recordingPrefix = ""
        state = .idle
        didJustSend = false
        statusMessage = "Tap to record"
        errorMessage = nil
        resetAudioLevels()
    }

    func reRecord() {
        // Guard FIRST. This cleared the transcript and forced `.idle` before
        // calling `startRecording`, which then refused mid-send — destroying
        // the draft and starting nothing.
        guard canStartRecording else { return }
        transcript = ""
        recordingPrefix = ""
        state = .idle
        startRecording()
    }

    /// Whether the recorder will actually start.
    ///
    /// Shared by the model and the buttons, so a control cannot look available
    /// while the action silently no-ops.
    var canStartRecording: Bool {
        state != .recording && !isSendInFlight
    }

    /// Whether appending more dictation will work.
    var canAppendRecording: Bool {
        canStartRecording && !transcript.isEmpty
    }

    func appendRecording() {
        startRecording()
    }

    // MARK: - Paragraph breaks

    /// Ends the current paragraph and starts a fresh one in the transcript.
    func insertParagraphBreak() {
        guard state == .recording else { return }
        speechClient.insertBreak()
    }

    func saveToFile() {
        let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }

        let panel = NSSavePanel()
        panel.title = "Save Transcript"
        panel.nameFieldStringValue = defaultFileName()
        panel.allowedContentTypes = [.plainText]
        panel.canCreateDirectories = true

        // Default to tmp/voice/ in the project
        let projectRoot = ProcessInfo.processInfo.environment["KHEF_PROJECT_ROOT"]
            ?? (FileManager.default.homeDirectoryForCurrentUser.path + "/projects/khef")
        let voiceDir = "\(projectRoot)/tmp/voice"
        try? FileManager.default.createDirectory(atPath: voiceDir, withIntermediateDirectories: true)
        panel.directoryURL = URL(fileURLWithPath: voiceDir)

        let response = panel.runModal()
        guard response == .OK, let url = panel.url else { return }
        do {
            try (text + "\n").write(to: url, atomically: true, encoding: .utf8)
            statusMessage = "Saved to \(url.lastPathComponent)"
            errorMessage = nil
        } catch {
            errorMessage = "Save failed: \(error.localizedDescription)"
        }
    }

    private func defaultFileName() -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let timestamp = formatter.string(from: Date())
        let target = draftTarget.isEmpty ? "transcript" : draftTarget
        return "\(target)-\(timestamp).txt"
    }

    /// Map selection keys to the sessions they refer to.
    ///
    /// `selectedTargets` holds nicknames when a session has one, but a nickname
    /// can move between sessions while the id is stable. The voice exchange
    /// transport reserves per session id, so sends must address the id and keep
    /// the nickname only for display.
    ///
    /// Does NOT filter by voice-reply capability. Dictation to any session works
    /// and predates this feature; only the spoken reply is Claude-only.
    func resolveTargets() -> [(id: String, label: String)] {
        selectedTargets.compactMap { key in
            guard let session = sessions.first(where: { $0.nickname == key || $0.id == key }) else {
                return nil
            }
            return (id: session.id, label: session.displayName)
        }
    }

    func send() {
        // `canSend` now carries the state and in-flight gates, so this single
        // guard covers recording-send and double-send as well as empty text.
        guard canSend else { return }
        isBusy = true
        errorMessage = nil

        // Resolve selection keys (which are nicknames when present) to actual
        // session ids. The live-message route accepts either, but the voice
        // exchange transport reserves per session id — a nickname can move
        // between sessions, so reserving on one would be ambiguous. Phase 3
        // sends these ids to /api/voice/exchanges.
        let targets = resolveTargets()

        // Second guard, independent of canSend. An empty resolution must never
        // reach the success branch below: `delivered` would be empty with no
        // lastError, which reads as success and reports "Sent to 0 sessions"
        // while the transcript is cleared.
        guard !targets.isEmpty else {
            isBusy = false
            errorMessage = "No active session selected"
            statusMessage = "Send failed"
            return
        }

        let body = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionsSnapshot = sessions
        let coordinatorTargets = targets.map { target in
            VoiceExchangeCoordinator.Target(
                id: target.id,
                label: target.label,
                supportsVoiceReplies: sessionsSnapshot.first { $0.id == target.id }?.supportsVoiceReplies ?? false
            )
        }

        isSendInFlight = true
        sendTask = Task { [coordinator, senderName] in
            defer {
                Task { @MainActor in
                    self.isBusy = false
                    self.isSendInFlight = false
                }
            }
            do {
                let outcome = try await coordinator.send(
                    transcript: body,
                    to: coordinatorTargets,
                    senderLabel: senderName
                )
                await MainActor.run { self.applySendOutcome(outcome, prompt: body) }
            } catch {
                await MainActor.run {
                    // The user cancelled mid-send. The coordinator has already
                    // released whatever was created, and the UI has moved on to
                    // whatever the user did instead — do not stamp "Send failed"
                    // over their newer state.
                    if (error as? VoiceCoordinatorError) == .abandonedDuringSend {
                        // The coordinator released everything — including waits
                        // that predated this send. Returning without clearing
                        // left spinners for exchanges that no longer exist.
                        self.awaitingTargetLabels.removeAll()
                        self.awaitingTargetIDs.removeAll()
                        return
                    }

                    switch error as? VoiceCoordinatorError {
                    case .operationInFlight:
                        self.errorMessage = "Another send is still finishing"
                    case .allTargetsAlreadyAwaiting(let labels):
                        // Name them: "cancel first" was unhelpful when the user
                        // only wanted to reach a DIFFERENT session.
                        self.errorMessage = labels.count == 1
                            ? "\(labels[0]) still owes a reply"
                            : "\(labels.joined(separator: ", ")) still owe replies"
                    default:
                        self.errorMessage = error.localizedDescription
                    }
                    self.statusMessage = "Send failed"
                }
            }
        }
    }

    /// Mirror a coordinator result into presentation state. The coordinator owns
    /// the lifecycle; this only decides what the user sees.
    private func applySendOutcome(
        _ outcome: VoiceExchangeCoordinator.SendOutcome,
        prompt: String
    ) {
        didJustSend = true
        // The body captured at SEND, not the live transcript: the editor can
        // change while the coordinator call is in flight, and the user may
        // already be dictating a replacement. Both branches set it — the quote
        // line is shown in `sent` and in `awaiting`.
        lastSentPrompt = prompt
        // A send can BOTH partially fail and skip a blocked target, and those
        // are different facts about different sessions. Assigning each to
        // `errorMessage` in turn let the second silently erase the first — the
        // user saw "Skipped nonah" and never learned another delivery had
        // errored. They accumulate and are shown together.
        var notices: [String] = []
        if let partial = outcome.partialFailure {
            notices.append("Partial send: \(partial.localizedDescription)")
        }
        // Skipped targets must be SAID. Silently sending to a subset and
        // reporting "Sent to 1 session" reads as success for the whole
        // selection, so the user believes a session received something it
        // never did. Not an error — the delivery genuinely succeeded.
        if !outcome.blocked.isEmpty {
            let names = outcome.blocked.joined(separator: ", ")
            notices.append(
                outcome.blocked.count == 1
                    ? "Skipped \(names) — still owes a reply"
                    : "Skipped \(names) — still owe replies"
            )
        }
        if !notices.isEmpty {
            errorMessage = notices.joined(separator: " · ")
        }

        // Every send shows "Sent" briefly, so delivery is visibly acknowledged
        // before anything else happens. What follows depends on whether a reply
        // is coming.
        state = .sent
        statusMessage = outcome.delivered.count == 1
            ? "Sent to \(outcome.delivered[0])"
            : "Sent to \(outcome.delivered.count) sessions"

        guard !outcome.awaiting.isEmpty else {
            // Nothing will reply; the panel returns to idle.
            startSentDisplayWindow()
            return
        }

        // Exchange bookkeeping and POLLING START NOW, not after the display
        // window. Delaying the poll to match a presentation delay would lose
        // 1.5 seconds of a wait that can already run for minutes.
        awaitingTargetLabels = outcome.awaitingLabels
        // Ids decide eligibility; labels only drive spinners. The outcome
        // carries every outstanding id, not just what this send added.
        awaitingTargetIDs = outcome.awaitingTargetIDs
        repliesAtSendTime = replies.count
        isTakingAWhile = false
        startReplyPolling()

        startSentDisplayWindow()
    }

    /// Poll this instance's inbox until every pending exchange has answered or
    /// the server-side TTL has passed.
    ///
    /// Bounded deliberately: Stop does not fire when the user interrupts a turn,
    /// so a reply may simply never arrive. Without a give-up the panel would wait
    /// forever on an answer that is not coming.
    private func startReplyPolling() {
        replyPollTask?.cancel()
        let startedAt = now()

        let waiter = waitBetweenPolls
        replyPollTask = Task { [weak self] in
            while !Task.isCancelled {
                await waiter()
                // Cancellation is observed explicitly rather than via a thrown
                // CancellationError: `try?` would swallow it and fall through to
                // one more pollOnce, and a replacement poll may already be
                // running against a newer batch.
                if Task.isCancelled { return }
                guard let self else { return }

                let elapsed = self.now().timeIntervalSince(startedAt)
                let done = await self.pollOnce(elapsed: elapsed)
                if done {
                    // Clear the handle so recovery polling can resume. Leaving it
                    // set after a normal completion would block recovery for the
                    // rest of the process lifetime.
                    self.clearReplyPollHandle()
                    return
                }
            }
        }
    }

    /// One poll cycle. Returns true when polling should stop.
    ///
    /// The coordinator performs the fetch, the merge and the cutoff decision;
    /// this only translates the outcome into what the user sees.
    private func pollOnce(elapsed: TimeInterval) async -> Bool {
        // Bookkeeping (`isTakingAWhile`) is the poll's own state and always
        // applies. The STATUS TEXT is composer presentation, so it waits for
        // the ownership check below — otherwise a slow outstanding exchange
        // overwrites "Recording…" while the user is still dictating.
        let crossedStillWorking = elapsed > Self.stillWorkingAfter && !isTakingAWhile
        if crossedStillWorking { isTakingAWhile = true }

        // One atomic result: outcome, what was newly ingested, and the reply
        // snapshot. Reading those as separate awaits let another actor call
        // overwrite the shared value in between.
        let result = await coordinator.poll(elapsed: elapsed, giveUpAfter: Self.giveUpAfter)
        replies = result.replies
        // Exchange bookkeeping: always applies, composer-owned or not. A chip
        // must stop spinning the moment its own exchange resolves.
        //
        // The PREVIOUS set is kept so the status can tell whether anything
        // actually changed. Comparing against the set after assignment is
        // self-referential — labels are unique, so the count always matched
        // and the status never refreshed.
        let previouslyOutstanding = awaitingTargetLabels
        awaitingTargetLabels = Set(result.pendingLabels)
        awaitingTargetIDs = result.pendingTargetIDs

        // ORDER MATTERS, in three separate steps.
        //
        // 1. Exchange bookkeeping always applies — it is the poll's own state.
        // 2. Composer state changes ONLY while the poll still owns the composer
        //    (`.awaiting`). Once the user has moved to `.recording` or
        //    `.review`, a late reply must not drag them back to `.sent`.
        // 3. Playback runs LAST. It previously ran first, so playback set
        //    `.playing` and the outcome switch immediately overwrote it with
        //    `.sent` — the reply spoke with the panel showing the wrong state.
        // The poll owns the composer while it is presenting the send as well:
        // `.sent` is the brief confirmation shown before the wait, and an
        // exchange that resolves inside that window must still be able to
        // record that it resolved.
        let ownsComposer = state == .awaiting || state == .sent
        if crossedStillWorking, ownsComposer {
            statusMessage = "Still working\u{2026}"
        }
        let done: Bool

        switch result.outcome {
        case .keepWaiting:
            // Only while the panel is actually showing the wait. During the
            // `.sent` confirmation the presentation belongs to that window, and
            // its timer reads the fresh set when it fires.
            if state == .awaiting, awaitingTargetLabels != previouslyOutstanding {
                applyStatus(for: .awaiting)
            }
            done = false

        case .complete:
            isTakingAWhile = false
            if ownsComposer {
                state = .sent
                let arrived = replies.count - repliesAtSendTime
                statusMessage = arrived == 1
                    ? "Reply from \(replies[replies.count - 1].displayTarget)"
                    : "\(arrived) replies"
            }
            done = true

        case .giveUp(let abandoned):
            // The coordinator has already released these server-side. Expiry is
            // PER EXCHANGE now, so this can be a PARTIAL give-up: one wait aged
            // out while others are still running. Ending the poll here stranded
            // them — live on the server, no longer polled, their spinners
            // frozen until recovery happened to notice.
            isTakingAWhile = false
            let stillWaiting = result.pendingCount > 0
            if ownsComposer, !stillWaiting {
                state = .sent
                let arrived = replies.count - repliesAtSendTime
                statusMessage = arrived == 0
                    ? "No reply — gave up"
                    : "\(arrived) of \(arrived + abandoned.count) replied — gave up waiting"
            } else if ownsComposer {
                // Name only what expired; the rest is still coming.
                statusMessage = abandoned.count == 1
                    ? "One target gave up \u{00B7} still waiting"
                    : "\(abandoned.count) targets gave up \u{00B7} still waiting"
            }
            done = !stillWaiting
        }

        // Last: the speech gate reads `state`, so this must see the FINAL
        // composer state. While recording it defers; otherwise it may speak.
        handleSurfacedReplies(result.newlyIngested)
        return done
    }

    /// Surface replies addressed to this install that no active wait is tracking.
    ///
    /// The inbox is per-install and holds messages for 24h, so a reply produced
    /// after a quit — or after a crash mid-wait — is still there. A single fetch
    /// at launch is not enough: if the app restarts WHILE the agent is working,
    /// that fetch is empty and the reply lands minutes later with no pending map
    /// and no poll running, so it would stay stranded until some future launch
    /// happened to catch it. This runs on an interval for as long as the app is
    /// alive.
    ///
    /// Retention note: recovery only INGESTS. Acknowledgement happens in
    /// `handleSurfacedReplies` once a reply has been spoken — or delivered while
    /// muted, which counts as delivery since muting suppresses audio only.
    private func startInboxRecoveryPolling() {
        guard recoveryTask == nil else { return }
        recoveryTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.recoverPendingReplies()
                do {
                    try await Task.sleep(nanoseconds: Self.recoveryPollInterval)
                } catch {
                    return
                }
            }
        }
    }

    func recoverPendingReplies() async {
        // The active send poll owns the inbox while a wait is in flight; running
        // both would double-ingest and race on the coordinator's pending map.
        guard replyPollTask == nil else { return }

        let result = await coordinator.recoverUntrackedReplies()
        let surfaced = result.newlyIngested.count

        // Retry outstanding ACKs even when nothing new arrived. A failed ACK
        // has no other trigger: repeat delivery is deduped upstream, so an
        // early return here would strand it forever.
        if surfaced == 0 {
            if speechQueue.hasUnacknowledged { acknowledgeDelivered() }
            return
        }
        replies = result.replies

        if state == .idle || state == .sent {
            statusMessage = surfaced == 1
                ? "Reply from \(replies[replies.count - 1].displayTarget)"
                : "\(surfaced) replies waiting"
        }
        // Recovery can land while the mic is live; the queue defers rather
        // than discarding.
        handleSurfacedReplies(result.newlyIngested)
    }

    private func clearReplyPollHandle() {
        replyPollTask = nil
    }

    // MARK: - Playback

    private var speechGate: SpeechQueue.Gate {
        if state == .recording { return .recording }
        return speakReplies ? .open : .muted
    }

    /// Queue every newly surfaced reply, then speak and acknowledge.
    ///
    /// Called from EVERY poll outcome and from recovery. Speaking only on
    /// `.complete` left a partial batch silent forever: if one target replied
    /// and another hung, the first was never spoken even after the give-up.
    private func handleSurfacedReplies(_ surfaced: [VoiceReply]) {
        // Record the gate IN FORCE NOW. Inferring it later cannot work: by the
        // time anyone asks, the mic is usually down and the mute state changed.
        let reason: ReplyHistory.UnheardReason?
        switch speechGate {
        case .muted: reason = .muted
        case .recording: reason = .recording
        case .open: reason = nil
        }
        speechQueue.enqueue(surfaced)
        for reply in surfaced {
            // Queued entries are protected from eviction: they are going to
            // speak, and a reply that speaks with no history row has nowhere to
            // report progress or be marked heard.
            history.insert(
                reply,
                unheardReason: reason,
                currentlyPlaying: playback?.replyID,
                queued: speechQueue.pendingIDs
            )
        }
        speakNextIfPossible()
        // Muting must drop the audio backlog on ARRIVAL too, not only on the
        // toggle edge. Otherwise a reply that lands while already muted stays
        // queued and a later arrival pops it — the backlog autoplay the
        // requirement rules out. The text stays visible and is still ACKed.
        if speechGate == .muted {
            speechQueue.clearPending()
            // A muted burst larger than capacity was protected on insert and
            // then had its protection cleared here — without this the history
            // stayed over capacity forever.
            reconcileHistoryCapacity()
        }
        // After taking from the queue, so a just-started reply is included.
        acknowledgeDelivered()
    }

    /// Start the next queued reply if nothing is speaking and the gate allows.
    private func speakNextIfPossible() {
        guard let next = speechQueue.next(gate: speechGate) else { return }
        beginPlayback(of: next)

        if state != .playing { stateBeforePlayback = state }
        state = .playing
        playbackGeneration &+= 1
        let generation = playbackGeneration

        speechPlayer.speak(next.content) { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                // A completion from a superseded attempt must not touch current
                // state — it may arrive after a replay has already begun.
                let accepted = generation == self.playbackGeneration
                self.onPlaybackCompletionEvaluatedForTesting?(accepted, "automatic")
                guard accepted else { return }

                self.speechQueue.finishedSpeaking()
                // An accepted natural completion means it was heard in full,
                // regardless of where the last progress callback landed.
                if let finished = self.playback?.replyID {
                    self.history.markHeard(finished)
                }
                self.playback = nil
                // Protection lifted: trim anything held past capacity while
                // this reply was queued or speaking.
                self.reconcileHistoryCapacity()
                self.acknowledgeDelivered()

                if self.speechQueue.hasPending {
                    // Non-destructive: speakNextIfPossible performs the only take.
                    self.speakNextIfPossible()
                } else if self.state == .playing {
                    self.restoreStateAfterPlayback()
                }
            }
        }
    }

    /// ACK by exact id what has been delivered to this instance.
    ///
    /// Muted replies are acknowledged too — muting suppresses audio, not
    /// delivery — while remaining visible locally. Deferred (recording) replies
    /// are NOT acknowledged, because they have not been delivered yet.
    private func acknowledgeDelivered() {
        let ids = speechQueue.takeUnacknowledged(gate: speechGate)
        guard !ids.isEmpty else { return }
        ackTaskForTesting = Task { [coordinator] in
            for id in ids {
                let ok = await coordinator.acknowledge(replyID: id)
                await MainActor.run {
                    // Only a confirmed ACK is final; a failure returns the id to
                    // the pool so the next pass retries it.
                    if ok { self.speechQueue.ackSucceeded(id) }
                    else { self.speechQueue.ackFailed(id) }
                }
            }
        }
    }

    /// What the Mute button does.
    ///
    /// A named action rather than the view toggling the property inline: with
    /// the toggle written in the view, removing it broke no test, because every
    /// test drove `speakReplies` directly. This is the seam that makes the
    /// button's wiring provable.
    func toggleMute() {
        speakReplies.toggle()
    }

    /// True when spoken replies are currently silenced. The button renders from
    /// this rather than negating the stored flag at each call site.
    var isMuted: Bool { !speakReplies }

    /// Start tracking playback of `reply` and wire progress through to history.
    private func beginPlayback(of reply: VoiceReply) {
        let preparation = SpeechText.preparation(reply.content)
        playback = Playback(replyID: reply.id, progress: 0, isPaused: false)

        speechPlayer.onProgress = { [weak self] utf16Offset in
            Task { @MainActor in
                guard let self, self.playback?.replyID == reply.id else { return }
                let fraction = preparation.progress(atUTF16Offset: utf16Offset)
                self.playback?.progress = fraction
                // Heard at the threshold — stopping earlier leaves it unheard,
                // which is what makes "unheard" worth showing.
                self.history.reportProgress(fraction, for: reply.id)
            }
        }
    }

    /// Replies available to replay on request, NEWEST FIRST — the order the
    /// reply list displays them in.
    ///
    /// Phase 5b surfaces these as a list with a Play control; nothing here
    /// plays automatically. Excludes rows awaiting an undo.
    var replayableReplies: [VoiceReply] { history.active.map(\.reply) }

    /// Speak a retained reply again. User-initiated only.
    ///
    /// Ends any "Play unheard" run: pressing play on a specific row is a
    /// deliberate choice of what to hear next.
    func replay(_ reply: VoiceReply) {
        cancelUnheardQueue()
        guard let entry = history.entry(id: reply.id), !entry.isPendingDeletion else { return }
        // Choosing a row REPLACES whatever is speaking, per the design: one
        // reply plays at a time, and pressing play on another row starts it
        // from zero. Refusing while busy made the button do nothing at exactly
        // the moment a user would press it.
        interruptCurrentPlayback()
        startReplay(of: entry.reply)
    }

    /// Stop and discard the current utterance so another can take its place.
    ///
    /// Retires the generation so the stopped utterance's completion cannot
    /// advance the queue or settle its replacement.
    ///
    /// Mutation note: removing this bump alone SURVIVES, because every current
    /// caller starts a replacement through `startReplay`, which bumps the
    /// generation itself and supersedes the stale closure. Removing both kills
    /// the test, so the property is covered — it is simply not attributable to
    /// this line. Kept so the method is correct on its own terms: a future
    /// caller that interrupts WITHOUT starting a replacement would otherwise
    /// leave the stopped utterance's completion live.
    private func interruptCurrentPlayback() {
        guard playback != nil || speechQueue.current != nil else { return }
        speechPlayer.stop()
        playbackGeneration &+= 1
        speechQueue.interrupt()
        playback = nil
    }

    /// Start speaking a retained reply. Shared by the row Play button and the
    /// "Play unheard" run, so both settle through the same completion.
    private func startReplay(of reply: VoiceReply) {
        guard speakReplies, state != .recording else { return }
        // History decides what is retained; the queue only decides whether the
        // synthesizer is free.
        guard let entry = history.entry(id: reply.id), !entry.isPendingDeletion else { return }

        // Playing a reply MANUALLY takes it out of the automatic queue. Left in
        // `pending`, it would be spoken a second time when the drain resumed —
        // the user hears the same reply twice for having chosen it. `remove`
        // keeps the delivered/ACK obligation, so acknowledgement is unaffected.
        if speechQueue.pendingIDs.contains(entry.id) {
            speechQueue.remove(id: entry.id)
        }

        guard speechQueue.beginReplay(entry.reply) else { return }
        beginPlayback(of: entry.reply)

        if state != .playing { stateBeforePlayback = state }
        state = .playing
        playbackGeneration &+= 1
        let generation = playbackGeneration

        speechPlayer.speak(entry.reply.content) { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                let accepted = generation == self.playbackGeneration
                self.onPlaybackCompletionEvaluatedForTesting?(accepted, "replay")
                guard accepted else { return }
                self.speechQueue.finishedSpeaking()
                if let finished = self.playback?.replyID {
                    self.history.markHeard(finished)
                }
                self.playback = nil
                self.reconcileHistoryCapacity()
                // Manual playback owes the same acknowledgement as automatic
                // playback: taking a reply out of the speak queue transfers who
                // plays it, not whether the server still holds it.
                self.acknowledgeDelivered()
                if !self.unheardQueue.isEmpty {
                    self.advanceUnheardQueue()
                } else if self.speechQueue.hasPending {
                    self.speakNextIfPossible()
                } else if self.state == .playing {
                    self.restoreStateAfterPlayback()
                }
            }
        }
    }

    /// Show "Sent" briefly, then move to `next`.
    ///
    /// Presentation only. Polling and exchange bookkeeping already started, so
    /// the window never delays the actual wait.
    private func startSentDisplayWindow() {
        sentTask?.cancel()
        sentTask = Task { [weak self, after] in
            await after(Self.sentDisplayDuration)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self else { return }

                // Resolve the destination NOW, not when the window was
                // scheduled. Polling starts immediately, so a fast reply can
                // complete the exchange inside this 1.5s window — a captured
                // `.awaiting` would then park the panel on "waiting" with
                // nothing pending and no poll running.
                let destination = self.destinationAfterSent()

                // A reply that arrived inside the window already moved the
                // panel to `.playing`. Do not overwrite it; update what
                // playback will restore to instead, or the transition is lost.
                guard self.state == .sent else {
                    if self.state == .playing, self.stateBeforePlayback == .sent {
                        self.stateBeforePlayback = destination
                    }
                    return
                }

                self.state = destination
                self.applyStatus(for: destination)
            }
        }
    }

    /// Where the panel goes when the delivery confirmation ends.
    ///
    /// Derived from what is actually still outstanding rather than from what
    /// was outstanding at send.
    private func destinationAfterSent() -> VoiceComposerState {
        awaitingTargetLabels.isEmpty ? .idle : .awaiting
    }

    /// Leave playback and return to whatever the panel was showing before.
    ///
    /// State and status move TOGETHER. Restoring the state alone left pairs
    /// like `.idle` + "Reply from nonah" on screen — and the destination can be
    /// rewritten mid-playback by the delivery-confirmation timer, so the status
    /// that was correct when playback began is not necessarily correct now.
    private func restoreStateAfterPlayback() {
        let destination = stateBeforePlayback ?? .sent
        stateBeforePlayback = nil
        state = destination
        applyStatus(for: destination)
    }

    private func applyStatus(for state: VoiceComposerState) {
        switch state {
        case .idle:
            statusMessage = "Tap to record"
        case .awaiting:
            // Reads what is STILL outstanding, not what was sent: after one of
            // two targets replies, the panel must say one, not two.
            statusMessage = awaitingTargetLabels.count == 1
                ? "Waiting for \(awaitingTargetLabels.first ?? "a reply")\u{2026}"
                : "Waiting for \(awaitingTargetLabels.count) replies\u{2026}"
        case .sent:
            // Reached by restoring after playback that began from `.sent`. The
            // reply has been heard, so the arrival message is stale — but the
            // replies are still on screen, which is what `.sent` shows.
            let arrived = replies.count - repliesAtSendTime
            statusMessage = arrived == 1
                ? "1 reply"
                : "\(arrived) replies"
        case .review, .recording, .playing:
            // Left alone: review and recording own their own messages, and
            // playing is never a restoration destination.
            break
        }
    }

    /// Begin the window in which a deleted reply can be restored.
    ///
    /// Replaces any window already running: only one row is undoable, and the
    /// new delete has already committed the previous one.
    private func startUndoWindow() {
        undoTask?.cancel()
        undoTask = Task { [weak self, after] in
            await after(Self.undoWindow)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self else { return }
                self.history.commitPendingDelete()
                // The row finally left the list, so anything held past capacity
                // by that row's presence can now go.
                self.reconcileHistoryCapacity()
            }
        }
    }

    /// Restore the reply awaiting deletion, cancelling its window.
    ///
    /// The cancel is defensive rather than load-bearing: `ReplyHistory.undoDelete`
    /// clears `pendingDeleteID`, so an orphaned expiry finds nothing to commit.
    /// Cancelling anyway keeps the intent explicit and avoids relying on that
    /// coupling holding as either type changes.
    func undoDelete() {
        undoTask?.cancel()
        undoTask = nil
        history.undoDelete()
    }

    /// Speak every unheard reply, oldest first.
    ///
    /// Oldest first because they are read as a backlog: hearing the newest
    /// answer before the question it followed is disorienting. Pressing play on
    /// any row, or stopping, cancels the run.
    func playUnheard() {
        guard speakReplies, state != .recording else { return }

        // Snapshot BEFORE interrupting, and bail out if there is nothing to
        // play. Interrupting first meant that pressing the button with no
        // backlog stopped the current reply and then returned, leaving the
        // composer `.playing` with no playback. Stopping does not change heard
        // state, so the set taken here is the same one the run would find.
        let queue = history.unheardOldestFirst.map(\.id)
        guard let first = queue.first, let entry = history.entry(id: first) else { return }

        // The current reply is deliberately replaced by the run.
        interruptCurrentPlayback()

        // Ownership transfer happens per entry in `startReplay`, as the run
        // reaches each one — a bulk removal here would be doing the same work
        // earlier, and was verified redundant by mutation.

        unheardQueue = Array(queue.dropFirst())
        startReplay(of: entry.reply)
    }

    /// Take the next entry from the "Play unheard" run, if one is active.
    private func advanceUnheardQueue() {
        guard !unheardQueue.isEmpty else { return }
        let nextID = unheardQueue.removeFirst()
        guard let entry = history.entry(id: nextID), !entry.isPendingDeletion else {
            // Deleted or evicted while the run was in flight — skip it rather
            // than stalling the whole run.
            advanceUnheardQueue()
            return
        }
        startReplay(of: entry.reply)
    }

    /// Abandon a "Play unheard" run. Any explicit playback action ends it.
    private func cancelUnheardQueue() {
        unheardQueue.removeAll()
    }

    /// Trim history once whatever was protecting entries has gone.
    ///
    /// Deferred eviction keeps queued and currently-playing replies alive past
    /// capacity. Protection normally lifts when an utterance settles, but mute,
    /// stop and delete can remove it with nothing finishing, so every one of
    /// those paths reconciles explicitly.
    private func reconcileHistoryCapacity() {
        history.enforceCapacity(
            currentlyPlaying: playback?.replyID,
            queued: speechQueue.pendingIDs
        )
    }

    /// Hold the current reply where it is, on request.
    ///
    /// The deliberate counterpart to the pause that opening the microphone
    /// performs: same mechanism, but the user asked for it. Refused when the
    /// player will not accept it, so the UI never shows paused over live audio.
    func pausePlayback() {
        guard playback?.isPaused == false, speechPlayer.pause() else { return }
        playback?.isPaused = true
    }

    /// Continue a reply paused by opening the microphone. User-initiated only:
    /// nothing here resumes on its own.
    func resumePlayback() {
        // Never resume into a live microphone — that is the overlap the pause
        // existed to prevent.
        guard state != .recording else { return }
        guard playback?.isPaused == true, speechPlayer.resume() else { return }

        playback?.isPaused = false
        // Re-enter `.playing` and record what to restore. The mic stop already
        // moved the composer to `.review`, so without this the completion would
        // restore from whatever state happened to be current.
        if state != .playing { stateBeforePlayback = state }
        state = .playing
    }

    /// Delete a reply from history, stopping it if it is the one speaking.
    func deleteReply(id: String) {
        // Resolve first: `speechQueue.remove` records a delivered/ACK
        // obligation even for an id that was never retained, so an unknown
        // delete must not reach it. "Unknown delete is a no-op" holds through
        // the view model, not only inside ReplyHistory.
        guard history.entry(id: id) != nil else { return }

        if playback?.replyID == id {
            // The proven path: it stops the player, retires the generation so
            // the scheduled completion cannot advance a successor, releases the
            // queue slot, and restores the composer state.
            stopSpeaking()
        } else {
            // A queued reply must leave the SPEAK queue too. Marking it deleted
            // in history alone left it in `pending`, so it spoke minutes later
            // despite the user having deleted it. `remove` keeps the ACK
            // obligation: the reply was delivered, and the server still holds
            // it until acknowledged.
            speechQueue.remove(id: id)
        }
        history.delete(id: id)
        // Whichever branch ran, an entry left the queue or the synthesizer.
        reconcileHistoryCapacity()
        startUndoWindow()
        // The reply is gone from the audio path either way; its ACK may still
        // be outstanding, so let the normal pass settle it.
        acknowledgeDelivered()
    }

    /// Stop playback, leaving the reply text in place.
    func stopSpeaking() {
        cancelUnheardQueue()
        speechPlayer.stop()
        playback = nil
        // Same reason as startRecording: retire the stopped utterance's
        // completion so it cannot advance the queue after the fact.
        playbackGeneration &+= 1
        speechQueue.finishedSpeaking()
        // `current` protection just lifted with nothing having finished.
        reconcileHistoryCapacity()
        if state == .playing {
            restoreStateAfterPlayback()
        }
    }

    var isSpeaking: Bool { speechPlayer.isSpeaking }

    /// The single path that abandons an in-flight wait.
    ///
    /// Delegates to the coordinator, which owns `pending` and performs the
    /// server-side release. The view model only drops its display mirror.
    private func abandonAwaiting() {
        replyPollTask?.cancel()
        replyPollTask = nil
        isTakingAWhile = false
        awaitingTargetLabels.removeAll()
        awaitingTargetIDs.removeAll()

        // The coordinator stays in `.abandoning` across its awaited DELETEs and
        // rejects a new send as `.operationInFlight`. Clearing the labels without
        // tracking this left Send enabled during that window — press it on a
        // slow API and it fails for a reason the panel had just said was gone.
        isCancellingWait = true
        cancelTask = Task { [weak self, coordinator] in
            await coordinator.abandon()
            await MainActor.run { self?.isCancellingWait = false }
        }
    }

    /// Stop waiting and release every pending exchange server-side.
    ///
    /// Deliberately KEEPS the transcript: the reason to stop waiting is usually
    /// that the prompt needs correcting and resending, so deleting it would
    /// force the user to dictate it again.
    func cancelAwaiting() {
        let destination: VoiceComposerState = transcript.isEmpty ? .idle : .review
        abandonAwaiting()

        switch state {
        case .recording:
            // The recogniser is live. Changing state here is the same live-mic
            // split that Clear had: the UI would leave `.recording` while audio
            // capture continued. Stopping the wait is not stopping the mic.
            break
        case .playing:
            // Audio is still running. Redirect where playback RESTORES to,
            // rather than overwriting the foreground — otherwise completion
            // would restore a `.awaiting` that no longer exists.
            stateBeforePlayback = destination
        default:
            state = destination
            statusMessage = transcript.isEmpty ? "Tap to record" : "Ready to send"
        }
    }

    /// True when there is an outstanding wait the user can abandon.
    var canCancelWait: Bool { !awaitingTargetLabels.isEmpty }

    /// True while the server-side release is still in flight.
    @Published private(set) var isCancellingWait = false

    /// Retained so a test can await the release rather than poll for it.
    private(set) var cancelTask: Task<Void, Never>?

    /// Dismiss a spoken/read reply and ACK it so it is not served again.
    func dismissReply(_ reply: VoiceReply) {
        // In-flight is NOT success: that request may still fail, and the
        // server would keep the reply while the queue believed it settled.
        // Only a confirmed ACK, or an in-flight one that will report its own
        // result, means dismiss should not send another.
        let ackHandledElsewhere = speechQueue.ackedIDs.contains(reply.id)
            || speechQueue.ackInFlightIDs.contains(reply.id)
        replies.removeAll { $0.id == reply.id }
        // Remove exactly this id. Marking every seen id acknowledged here left
        // the dismissed reply queued and still able to speak later.
        let wasSpeaking = speechQueue.remove(id: reply.id)
        if wasSpeaking {
            speechPlayer.stop()
            if state == .playing {
                restoreStateAfterPlayback()
            }
        }
        // Claim this id BEFORE spawning, so a concurrent recovery pass sees it
        // as in-flight and does not start a second request for the same reply.
        let owned = !ackHandledElsewhere && speechQueue.claimForAck(reply.id)

        Task { [coordinator] in
            if !owned {
                // Its ACK is already confirmed or will report its own result.
                // Drop the local copy only; the obligation stays in the queue
                // so a failure is retried.
                await coordinator.forgetLocally(replyID: reply.id)
            } else {
                let ok = await coordinator.acknowledge(replyID: reply.id)
                await coordinator.forgetLocally(replyID: reply.id)
                await MainActor.run {
                    if ok { self.speechQueue.ackSucceeded(reply.id) }
                    else { self.speechQueue.ackFailed(reply.id) }
                }
            }
        }
    }

    private func pushRecentTarget(_ session: ActiveSession) {
        let unique = [session] + recentTargets.filter { $0.id != session.id }
        recentTargets = Array(unique.prefix(3))
        defaults.set(recentTargets.map(\.id), forKey: DefaultsKey.recentTargetIDs)
    }

    func toggleRecordingFromMenuBar() {
        if state == .recording {
            stopRecording()
        } else {
            startRecording()
        }
    }

    private func pushAudioLevel(_ level: Float) {
        let mapped = CGFloat(max(0.08, min(level, 1)))
        audioLevels.removeFirst()
        audioLevels.append(mapped)
    }

    private func resetAudioLevels() {
        audioLevels = Array(repeating: 0.08, count: 12)
    }

    private func persistSelectedTarget() {
        defaults.set(draftTarget, forKey: DefaultsKey.selectedTarget)
    }

    private func restoreRecentTargets(from active: [ActiveSession]) {
        let savedIDs = defaults.stringArray(forKey: DefaultsKey.recentTargetIDs) ?? []
        // Match by id or nickname for resilience. The uniquing closure is
        // defensive rather than expected: sessions has a single-column primary
        // key, so duplicate ids are a constraint violation now. It stays because
        // uniqueKeysWithValues would TRAP on a duplicate, and a crash is a worse
        // failure than keeping the first occurrence.
        let byID = Dictionary(active.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let byNick = Dictionary(active.compactMap { s in s.nickname.map { ($0, s) } }, uniquingKeysWith: { first, _ in first })
        recentTargets = savedIDs.compactMap { byID[$0] ?? byNick[$0] }
        // If no persisted recents, seed with the first few active sessions
        if recentTargets.isEmpty {
            recentTargets = Array(active.prefix(3))
        }
        if !draftTarget.isEmpty, selectedTarget == nil, let session = active.first(where: { $0.nickname == draftTarget }) {
            draftTarget = session.nickname ?? session.id
            persistSelectedTarget()
        }
    }
}
