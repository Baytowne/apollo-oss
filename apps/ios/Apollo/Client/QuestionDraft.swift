import Foundation

/// Local selection only. The existing QuestionRequest resolution owns the wire format;
/// a draft cannot send or confirm an answer.
struct QuestionDraft: Equatable, Sendable {
    struct Attempt: Equatable, Sendable {
        let choices: Set<String>
        let text: String
    }

    var choices: Set<String> = []
    var writing = false
    var text = ""

    mutating func select(_ option: String, for question: QuestionRequest) {
        guard question.options.contains(option) else { return }
        if question.allowsMultiple {
            if choices.contains(option) { choices.remove(option) } else { choices.insert(option) }
        } else {
            choices = [option]
            writing = false
        }
    }

    mutating func toggleWriting(for question: QuestionRequest) {
        writing.toggle()
        if writing && !question.allowsMultiple { choices = [] }
    }

    func answerText(for question: QuestionRequest) -> String {
        if writing { return text }
        return question.allowsMultiple ? "" : question.options.first(where: choices.contains) ?? ""
    }

    func attempt(for question: QuestionRequest) -> Attempt? {
        let answer = answerText(for: question)
        let selected = question.allowsMultiple ? choices : []
        guard question.canSubmit(answer, choosing: selected) else { return nil }
        return Attempt(choices: selected, text: answer)
    }
}
