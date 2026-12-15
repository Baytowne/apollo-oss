import SwiftUI

/// A paused tool call, docked above the composer until it is answered. The buttons answer exactly this request (its
/// threadId and requestId); the card leaves only when the core's `approval/resolved` for that requestId arrives, never
/// on a local guess.
struct ApprovalCard: View {
    @Environment(ApolloStore.self) private var store
    let request: ApprovalRequest
    /// "1 of 2" when more requests wait behind this one.
    var position: String?
    @State private var sending: ApprovalDecision?
    @State private var error: String?
    @State private var timedOut = false
    @State private var confirmingDeny = false
    @State private var reason = ""
    @State private var showingCommand = false

    private var expiry: Date? { parseISODate(request.expiresAt) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                // A small warm badge carries the colour; the card itself stays graphite.
                NeedsInputPill(label: "Approval", spokenLabel: "Approval needed, \(request.toolName)")
                if let position {
                    Text(position).font(.caption).foregroundStyle(Palette.secondary)
                }
                Spacer()
                if timedOut {
                    Text("Expired").font(.caption).foregroundStyle(Palette.secondary)
                } else if let expiry {
                    Text("Denies in \(Text(timerInterval: Date.now...max(expiry, .now), countsDown: true))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Palette.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                if let reason = request.reason {
                    // A protected delete or one of the owner's gates: a plain sentence leads, the command waits below.
                    Text(reason)
                        .font(.subheadline)
                        .foregroundStyle(Palette.primary)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Text(request.title)
                        .font(.subheadline.monospaced())
                        .foregroundStyle(Palette.primary)
                        .lineLimit(3)
                }
                Text("\(request.toolName) · \(tierLabel)")
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
            }
            let shown = request.content.filter { content in
                // A terminal frame with no output that only repeats the title's command adds nothing.
                guard case .terminal(let command, let output, let exitCode) = content, output.isEmpty, exitCode == nil else { return true }
                let title = request.title.trimmingCharacters(in: .whitespaces)
                return title != command && title != "$ \(command)"
            }
            if !shown.isEmpty {
                if request.reason != nil {
                    DisclosureGroup("Show Command", isExpanded: $showingCommand) { commandView(shown) }
                        .font(.caption)
                        .tint(Palette.secondary)
                } else {
                    commandView(shown)
                }
            }
            if let error { ErrorLine(message: error) }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { allowOnce; allowSession; deny }
                VStack(alignment: .leading, spacing: 8) { allowOnce; allowSession; deny }
            }
            .disabled(timedOut || sending != nil)
        }
        .padding(14)
        .background(Palette.raised, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.hairline, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .onAppear { AccessibilityNotification.Announcement("Approval needed: \(request.reason ?? request.title)").post() }
        .task(id: request.requestId) {
            // Disable the buttons when the core's deadline passes; the core then resolves it as denied.
            guard let expiry else { return }
            let wait = expiry.timeIntervalSinceNow
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            if !Task.isCancelled { timedOut = true }
        }
        .alert("Deny this request?", isPresented: $confirmingDeny) {
            TextField("Reason (optional)", text: $reason)
            Button("Deny", role: .destructive) { resolve(.deny) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(request.reason ?? request.title)
        }
    }

    private func commandView(_ shown: [ToolContent]) -> some View {
        CappedScroll(maxHeight: 200) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(shown.indices, id: \.self) { index in
                    ToolContentView(content: shown[index])
                }
            }
        }
    }

    private var allowOnce: some View {
        Button { resolve(.allowOnce) } label: {
            HStack(spacing: 6) {
                if sending == .allowOnce { ProgressView().controlSize(.small).tint(.black) }
                Text("Allow Once")
            }
        }
        .buttonStyle(PrimaryButtonStyle())
        .accessibilityIdentifier("request.allowOnce")
    }

    private var allowSession: some View {
        Button { resolve(.allowSession) } label: {
            HStack(spacing: 6) {
                if sending == .allowSession { ProgressView().controlSize(.small) }
                Text("Allow for Chat")
            }
        }
        .buttonStyle(QuietButtonStyle())
    }

    private var deny: some View {
        Button { confirmingDeny = true } label: {
            HStack(spacing: 6) {
                if sending == .deny { ProgressView().controlSize(.small) }
                Text("Deny")
            }
        }
        .buttonStyle(QuietButtonStyle(tint: Palette.danger, outlined: false))
    }

    private var tierLabel: String {
        switch request.tier {
        case .read: "reads files"
        case .write: "changes files"
        case .exec: "runs a command"
        }
    }

    private func resolve(_ decision: ApprovalDecision) {
        sending = decision
        error = nil
        Task {
            do {
                try await store.resolve(request, decision, reason: decision == .deny ? reason : nil)
                // Stay in the sending state until approval/resolved for this requestId removes the card.
            } catch {
                self.error = describe(error)
                sending = nil
            }
        }
    }
}

/// A vertical scroll area as tall as its content, up to `maxHeight`, so a long diff or question never pushes the
/// actions off a docked card.
struct CappedScroll<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: Content
    @State private var height: CGFloat = 0

    var body: some View {
        ScrollView {
            content.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .frame(height: min(max(height, 1), maxHeight))
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
    }
}
