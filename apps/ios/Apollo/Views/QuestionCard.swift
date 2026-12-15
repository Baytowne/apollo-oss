import SwiftUI

/// A question the agent asked, docked above the composer while the core waits. Every answer goes to exactly this
/// request (its threadId and requestId). Options only change a local draft; Submit sends the selected answer.
/// Multiple choice sends the ticked options in option order. "Other…" is always offered and
/// sends the owner's own trimmed text (alone, or alongside ticked options). The card leaves only when the core's
/// `question/answered` for that requestId arrives, never on a local guess.
/// The card can fold to one row so the chat behind it stays readable; it folds on its own while the composer has the
/// keyboard, and folding keeps the draft.
struct QuestionCard: View {
    @Environment(ApolloStore.self) private var store
    let question: QuestionRequest
    /// "1 of 2" when more requests wait behind this one.
    var position: String?
    /// The composer has the keyboard: show the folded row so the card never covers the whole chat.
    var composing = false
    /// Opening the folded card hands the keyboard back, so the card has room.
    var onExpand: () -> Void = {}
    /// The card's own answer field has the keyboard (the screen hides its composer to make room).
    var onAnswering: (Bool) -> Void = { _ in }

    private typealias Attempt = QuestionDraft.Attempt
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var draft = QuestionDraft()
    @FocusState private var textFocused: Bool
    @State private var sending: Attempt?
    @State private var failed: Attempt?
    @State private var error: String?
    @State private var timedOut = false
    @State private var sentCount = 0
    @State private var awaitingConfirmation = false
    @State private var minimized = false

    /// An older core's deadline; a current core's question waits with none.
    private var expiry: Date? { question.expiresAt.flatMap(parseISODate) }
    private var multiple: Bool { question.allowsMultiple }
    private var confirmed: Bool { !question.chosenAnswers.isEmpty }
    private var locked: Bool { timedOut || confirmed || sending != nil }
    private var canSubmit: Bool { question.canSubmit(draft.answerText(for: question), choosing: draft.choices) }
    private var folded: Bool { !confirmed && (minimized || (composing && !textFocused)) }

    var body: some View {
        Group {
            if folded { foldedRow } else { card }
        }
        .padding(folded ? 10 : 14)
        .background(Palette.raised, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.hairline, lineWidth: 1))
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: folded)
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: draft.writing)
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: error)
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: timedOut)
        .sensoryFeedback(.selection, trigger: draft.choices)
        .sensoryFeedback(.impact(weight: .light), trigger: sentCount)
        .sensoryFeedback(.error, trigger: error) { _, now in now != nil }
        .accessibilityElement(children: .contain)
        .onAppear { AccessibilityNotification.Announcement("Apollo asks: \(question.question)").post() }
        .onChange(of: textFocused) { _, now in onAnswering(now) }
        .onDisappear { if textFocused { onAnswering(false) } }
        .task(id: question.requestId) {
            // Lock the card when the core's deadline passes; the core then closes it with no answer.
            guard let expiry else { return }
            let wait = expiry.timeIntervalSinceNow
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            if !Task.isCancelled && !confirmed {
                timedOut = true
                textFocused = false
            }
        }
    }

    /// One row: the question and a way back in. The draft stays as it was.
    private var foldedRow: some View {
        Button {
            minimized = false
            onExpand()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "questionmark.bubble.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(timedOut ? Palette.secondary : Palette.approval)
                    .frame(width: 28, height: 28)
                    .background((timedOut ? Palette.secondary : Palette.approval).opacity(0.16), in: .circle)
                VStack(alignment: .leading, spacing: 1) {
                    Text(timedOut ? "Question expired" : position.map { "Apollo asks · \($0)" } ?? "Apollo asks")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Palette.secondary)
                    Text(question.question)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Palette.primary)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text(timedOut ? "Show" : "Answer")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.approval)
                Image(systemName: "chevron.up")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Palette.secondary)
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Apollo asks: \(question.question)")
        .accessibilityHint("Opens the question")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("question.folded")
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 8) {
                header
                if !confirmed { minimizeButton }
            }
            CappedScroll(maxHeight: textFocused ? 60 : 140) {
                Text(question.question)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Palette.primary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityAddTraits(.isHeader)
            if confirmed {
                Label("Answer confirmed", systemImage: "checkmark.circle")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Palette.added)
                    .accessibilityIdentifier("question.confirmed")
                Text(question.chosenAnswers.joined(separator: ", "))
                    .font(.body).foregroundStyle(Palette.primary).textSelection(.enabled)
            } else if timedOut {
                Label(sentCount == 0 ? "Expired. No answer was sent." : "Question closed. Check the conversation for confirmation.", systemImage: "clock.badge.xmark")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .accessibilityIdentifier("question.expired")
            } else {
                ScrollViewReader { proxy in
                    CappedScroll(maxHeight: textFocused ? 170 : 300) { options }
                        // Outside the scroll view, so the widened rows are not clipped by it.
                        .padding(.horizontal, -8)
                        .onChange(of: textFocused) { _, now in
                            // The list shrinks for the keyboard; keep the field being typed in on screen.
                            guard now else { return }
                            Task {
                                try? await Task.sleep(for: .milliseconds(300))
                                withAnimation(reduceMotion ? nil : .snappy) { proxy.scrollTo("question.otherField", anchor: .bottom) }
                            }
                        }
                }
                if let error { failure(error) }
                if draft.writing && draft.text.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.count > QuestionRequest.maxAnswer {
                    Text("Keep your answer under \(QuestionRequest.maxAnswer) characters.")
                        .font(.footnote).foregroundStyle(Palette.danger)
                }
                footer
            }
        }
    }

    // MARK: - Header

    private var header: some View {
        // The title leads with its muted subtitle; no icon badge competes with the question itself.
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(confirmed ? "Answer confirmed" : timedOut ? "Question expired" : "Apollo asks")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(timedOut ? Palette.secondary : Palette.primary)
                Text(confirmed ? "Recorded in this conversation" : timedOut ? "This question is closed" : multiple ? "Choose any, then submit" : "Choose one or write an answer")
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
            }
            Spacer(minLength: 8)
            if let position {
                Text(position)
                    .font(.caption2.weight(.medium).monospacedDigit())
                    .foregroundStyle(Palette.secondary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Palette.inset, in: .capsule)
                    .accessibilityLabel("Question \(position)")
            }
            if !timedOut, !confirmed, let expiry {
                // Quiet: a small clock and the remaining time, no colour until it is gone.
                Label {
                    Text(timerInterval: Date.now...max(expiry, .now), countsDown: true)
                        .monospacedDigit()
                } icon: {
                    Image(systemName: "clock")
                }
                .labelStyle(.titleAndIcon)
                .font(.caption2)
                .foregroundStyle(Palette.secondary.opacity(0.8))
                .accessibilityLabel(Text("Closes in \(Text(timerInterval: Date.now...max(expiry, .now), countsDown: true))"))
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// Folds the card to one row so the chat can be read; the draft is kept.
    private var minimizeButton: some View {
        Button {
            textFocused = false
            minimized = true
        } label: {
            Image(systemName: "chevron.down")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.secondary)
                .frame(width: 32, height: 32)
                .background(Palette.inset, in: .circle)
                .contentShape(.rect.inset(by: -6))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Minimize question")
        .accessibilityHint("Shows the chat. Your draft answer is kept.")
        .accessibilityIdentifier("question.minimize")
    }

    // MARK: - Options

    /// Rows sit straight on the card, divided by hairlines under the text, with no inner box. The rows' own 8pt inset
    /// (room for the pressed highlight) is pulled back where the list is placed, so indicators line up with the title.
    private var options: some View {
        VStack(spacing: 0) {
            ForEach(Array(question.options.enumerated()), id: \.element) { index, option in
                if index > 0 { Hairline().padding(.leading, 42) }
                row(option)
            }
            Hairline().padding(.leading, 42)
            other
        }
        .disabled(locked)
    }

    private func row(_ option: String) -> some View {
        let selected = draft.choices.contains(option)
        return Button {
            draft.select(option, for: question)
            textFocused = false
            error = nil
            failed = nil
        } label: {
            HStack(spacing: 12) {
                indicator(selected: selected)
                Text(option)
                    .font(.subheadline)
                    .foregroundStyle(Palette.primary)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(QuestionRowStyle())
        .accessibilityLabel(option)
        .accessibilityValue(selected ? "Selected" : "Not selected")
        .accessibilityHint("Selects this option. Submit sends your answer.")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("question.option")
    }

    /// Checkbox for multiple choice, radio for single.
    private func indicator(selected: Bool) -> some View {
        QuestionChoiceMark(multiple: multiple, selected: selected)
            .animation(reduceMotion ? nil : .snappy(duration: 0.18), value: selected)
            .frame(width: 22)
            .accessibilityHidden(true)
    }

    /// Always offered, so the agent never has to: reveals a field whose trimmed text is (part of) the answer.
    private var other: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                draft.toggleWriting(for: question)
                textFocused = draft.writing
                error = nil
                failed = nil
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: draft.writing ? "pencil.circle.fill" : "pencil.circle")
                        .font(.title3)
                        .foregroundStyle(draft.writing ? QuestionChoiceMark.fill : Palette.secondary.opacity(0.7))
                        .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                        .frame(width: 22)
                        .accessibilityHidden(true)
                    Text("Other…")
                        .font(.subheadline)
                        .foregroundStyle(Palette.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Palette.secondary)
                        .rotationEffect(.degrees(draft.writing ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 10)
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(QuestionRowStyle())
            .accessibilityLabel("Other, write your own answer")
            .accessibilityValue(draft.writing ? "Expanded" : "Collapsed")
            .accessibilityAddTraits(draft.writing ? .isSelected : [])
            .accessibilityIdentifier("question.other")
            if draft.writing {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("", text: $draft.text, prompt: Text(multiple ? "Add your own answer" : "Write your own answer").foregroundStyle(Palette.secondary), axis: .vertical)
                        .lineLimit(1...5)
                        .font(.subheadline)
                        .foregroundStyle(Palette.primary)
                        .padding(10)
                        .background(Palette.raised, in: .rect(cornerRadius: 10))
                        .focused($textFocused)
                        .submitLabel(.done)
                        .onSubmit { textFocused = false }
                        .onChange(of: draft.text) { error = nil; failed = nil }
                        .accessibilityLabel("Your answer")
                        .accessibilityIdentifier("question.otherText")
                    // A multi-line field's Return adds a line, so the keyboard needs its own way out.
                    if textFocused {
                        Button("Hide keyboard", systemImage: "keyboard.chevron.compact.down") { textFocused = false }
                            .labelStyle(.iconOnly)
                            .font(.body)
                            .foregroundStyle(Palette.secondary)
                            .frame(width: 44, height: 44)
                            .accessibilityIdentifier("question.hideKeyboard")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
                .transition(.opacity)
                .id("question.otherField")
            }
        }
    }

    // MARK: - Footer and errors

    private var footer: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(sending != nil ? (awaitingConfirmation ? "Waiting for confirmation…" : "Sending your answer…") : "Your answer is sent when you submit.")
                .font(.caption)
                .foregroundStyle(Palette.secondary)
                .accessibilityIdentifier("question.pending")
            HStack(spacing: 10) {
                if !draft.choices.isEmpty && sending == nil {
                    Button("Clear") { draft.choices = []; error = nil; failed = nil }
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                        .frame(minWidth: 44, minHeight: 44)
                }
                Spacer(minLength: 0)
                Button(action: submit) {
                    HStack(spacing: 6) {
                        if sending != nil { ProgressView().controlSize(.small).tint(.black) }
                        Text(submitTitle)
                    }
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(!canSubmit || locked)
                .accessibilityIdentifier("question.submit")
            }
        }
    }

    private var submitTitle: String {
        if sending != nil { return "Sending…" }
        guard multiple else { return "Submit answer" }
        let count = draft.choices.count + (draft.writing && !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? 1 : 0)
        return count > 0 ? "Submit (\(count))" : "Submit"
    }

    private func failure(_ message: String) -> some View {
        HStack(alignment: .center, spacing: 8) {
            ErrorLine(message: message)
            if let failed {
                Button("Retry") { send(failed) }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                    .frame(minWidth: 44, minHeight: 44)
                    .disabled(locked)
                    .accessibilityHint("Sends the same answer again")
                    .accessibilityIdentifier("question.retry")
            }
        }
        .transition(.opacity)
    }

    // MARK: - Sending

    private func submit() {
        guard let attempt = draft.attempt(for: question) else { return }
        send(attempt)
    }

    private func send(_ attempt: Attempt) {
        // One answer at a time: a second tap while a send is in flight does nothing.
        guard sending == nil, !timedOut, !confirmed else { return }
        sending = attempt
        awaitingConfirmation = false
        error = nil
        failed = nil
        textFocused = false
        sentCount += 1
        Task {
            do {
                try await store.answer(question, choosing: attempt.choices, with: attempt.text)
                awaitingConfirmation = true
                // Only question/answered confirms the choice; an RPC acknowledgement does not.
            } catch let rpc as RPCError where rpc.code == .requestExpired || rpc.code == .notFound {
                timedOut = true
                sending = nil
            } catch {
                self.error = describe(error)
                failed = attempt
                sending = nil
            }
        }
    }
}

/// A full-width list row that shows a soft rounded highlight while pressed; no box when at rest.
private struct QuestionRowStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Palette.primary.opacity(configuration.isPressed ? 0.06 : 0), in: .rect(cornerRadius: 10))
            .opacity(isEnabled ? 1 : 0.55)
    }
}

/// The choice mark: a filled blue radio with a white centre dot, or a filled blue rounded box with a white check;
/// a faint muted outline when not chosen.
private struct QuestionChoiceMark: View {
    static let fill = Color.blue
    let multiple: Bool
    let selected: Bool

    var body: some View {
        ZStack {
            if multiple {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(Palette.secondary.opacity(0.45), lineWidth: 1.5)
                    .opacity(selected ? 0 : 1)
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Self.fill)
                    .overlay {
                        Image(systemName: "checkmark")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(.white)
                    }
                    .opacity(selected ? 1 : 0)
                    .scaleEffect(selected ? 1 : 0.8)
            } else {
                Circle()
                    .strokeBorder(Palette.secondary.opacity(0.45), lineWidth: 1.5)
                    .opacity(selected ? 0 : 1)
                Circle()
                    .fill(Self.fill)
                    .overlay { Circle().fill(.white).frame(width: 8, height: 8) }
                    .opacity(selected ? 1 : 0)
                    .scaleEffect(selected ? 1 : 0.8)
            }
        }
        .frame(width: 20, height: 20)
    }
}
